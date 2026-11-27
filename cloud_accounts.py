"""Persistent account storage for Vercel instances that share a PostgreSQL database."""
import base64
import hashlib
import json
import os
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from uuid import UUID

import psycopg
from cryptography.fernet import Fernet, InvalidToken

from accounts import AccountStore
from agent import AudioAssessor, PracticeError
from client_models import ClientContext, validate_custom_host


CHUNK_BYTES = 2 * 1024 * 1024
MAX_AUDIO_BYTES = 30 * 1024 * 1024


def named_row(cursor):
    names = [column.name for column in cursor.description or ()]
    positions = {name: i for i, name in enumerate(names)}

    class Row(tuple):
        def __getitem__(self, key):
            return super().__getitem__(positions[key] if isinstance(key, str) else key)

    return Row


class Connection:
    def __init__(self, connection):
        self.connection = connection

    def execute(self, sql, params=()):
        return self.connection.execute(sql.replace('?', '%s'), params, prepare=False)


class CloudAccounts(AccountStore):
    integrity_error = psycopg.errors.UniqueViolation
    record_limit = 3_800_000

    def __init__(self, url):
        self.url = url
        self.init_limits()
        with self.connect() as db:
            self.advisory_lock(db, 'schema-v1')
            schema = self.schema.replace('BLOB', 'BYTEA').replace(' REAL', ' DOUBLE PRECISION')
            for statement in schema.split(';'):
                if statement.strip():
                    db.execute(statement)
            db.execute('''CREATE TABLE IF NOT EXISTS audio_upload_parts (
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                upload_id UUID NOT NULL, part SMALLINT NOT NULL, total SMALLINT NOT NULL,
                content BYTEA NOT NULL, expires DOUBLE PRECISION NOT NULL,
                PRIMARY KEY (user_id, upload_id, part))''')
            db.execute('CREATE INDEX IF NOT EXISTS audio_parts_expiry ON audio_upload_parts(expires)')
            db.execute('''CREATE TABLE IF NOT EXISTS cloud_limits (
                scope TEXT NOT NULL, bucket BIGINT NOT NULL, used INTEGER NOT NULL,
                PRIMARY KEY (scope, bucket))''')
            db.execute('''CREATE TABLE IF NOT EXISTS account_model_settings (
                user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                encrypted BYTEA NOT NULL)''')

    @contextmanager
    def connect(self):
        with psycopg.connect(self.url, connect_timeout=8, row_factory=named_row, prepare_threshold=None) as connection:
            yield Connection(connection)

    @staticmethod
    def advisory_lock(db, key):
        number = int.from_bytes(hashlib.sha256(key.encode()).digest()[:8], 'big', signed=True)
        db.execute('SELECT pg_advisory_xact_lock(?)', (number,))

    @contextmanager
    def account_operation(self, uid):
        # Multiple Vercel instances can receive requests for the same round.
        with self.connect() as db:
            db.execute("SET LOCAL lock_timeout = '7s'")
            try:
                self.advisory_lock(db, 'session:' + uid)
            except psycopg.errors.LockNotAvailable as exc:
                raise PracticeError('上一项操作仍在处理，请稍后重试。', 409) from exc
            yield

    def lock_record(self, db, uid):
        self.advisory_lock(db, 'history:' + uid)

    def throttle(self, key, limit=12):
        bucket = int(time.time()) // 600
        scope = hashlib.sha256(repr(key).encode()).hexdigest()
        with self.connect() as db:
            db.execute('DELETE FROM cloud_limits WHERE bucket < ?', (bucket-288,))
            self.take_quota(db, scope, bucket, limit, '尝试次数较多，请稍后再登录。')

    @staticmethod
    def take_quota(db, scope, bucket, limit, message):
        if limit <= 0:
            raise PracticeError(message, 429)
        row = db.execute('''INSERT INTO cloud_limits VALUES (?, ?, 1)
            ON CONFLICT (scope, bucket) DO UPDATE SET used = cloud_limits.used + 1
            WHERE cloud_limits.used < ? RETURNING used''', (scope, bucket, limit)).fetchone()
        if row is None:
            raise PracticeError(message, 429)

    def score_quota(self, uid):
        message = '网站默认模型的今日额度已用完，可以在模型设置中使用自己的 API。'
        bucket = int(time.time()) // 86400 * 144
        with self.connect() as db:
            self.take_quota(db, 'score:' + uid, bucket, int(os.getenv('OWNER_AI_USER_LIMIT', '5')), message)
            self.take_quota(db, 'score:global', bucket, int(os.getenv('OWNER_AI_DAILY_LIMIT', '30')), message)

    def model_cipher(self):
        key = os.getenv('IELTS_MODEL_SETTINGS_KEY')
        if not key:
            raise PracticeError('网站暂未配置个人 API 设置，请联系管理员。', 503)
        return Fernet(key.encode('ascii'))

    def load_model(self, uid, models):
        with self.connect() as db:
            row = db.execute('SELECT encrypted FROM account_model_settings WHERE user_id=?', (uid,)).fetchone()
        if row:
            try:
                settings = json.loads(self.model_cipher().decrypt(row[0]))
            except InvalidToken as exc:
                raise PracticeError('个人模型设置无法读取，请重新填写 API 设置。', 503) from exc
            if settings.pop('account_id') != uid:
                raise PracticeError('个人模型设置无法读取。', 503)
            candidate = AudioAssessor(key='', base_url='https://api.openai.com/v1')
            candidate.configure(settings['key'], settings['model'], settings['base_url'])
            validate_custom_host(candidate.base_url)
            models.custom = candidate

    def save_model(self, uid, models):
        with self.connect() as db:
            if models.custom is None:
                db.execute('DELETE FROM account_model_settings WHERE user_id=?', (uid,))
                return
            model = models.custom
            settings = dict(account_id=uid, key=model.key, model=model.model, base_url=model.base_url)
            encrypted = self.model_cipher().encrypt(json.dumps(settings).encode())
            db.execute('''INSERT INTO account_model_settings VALUES (?, ?)
                ON CONFLICT (user_id) DO UPDATE SET encrypted=excluded.encrypted''', (uid, encrypted))

    def load_context(self, uid, default, sid=None):
        context = ClientContext(default)
        context.mocks.clock = time.time
        context.mocks.cloud_clock = True
        context.models.before_default_request = lambda: self.score_quota(uid)
        try:
            self.load_model(uid, context.models)
        except PracticeError:
            context.models.custom = AudioAssessor(key='')
        self.restore(uid, context, sid=sid, cloud=True)
        return context

    def upload_part(self, uid, payload):
        upload_id = UUID(payload['upload_id'])
        part, total = payload.get('part_number'), payload.get('total')
        if type(part) is not int or type(total) is not int or not 0 <= part < total <= MAX_AUDIO_BYTES // CHUNK_BYTES:
            raise PracticeError('录音分片序号无效。')
        content = base64.b64decode(payload['chunk'], validate=True)
        if not 0 < len(content) <= CHUNK_BYTES or (part < total-1 and len(content) != CHUNK_BYTES):
            raise PracticeError('录音分片大小无效。')
        now = time.time()
        with self.connect() as db:
            self.advisory_lock(db, 'audio:' + uid)
            if part == 0:
                db.execute('DELETE FROM audio_upload_parts WHERE expires < ?', (now,))
            count = db.execute('SELECT COUNT(*) FROM audio_upload_parts WHERE user_id=? AND expires>?', (uid, now)).fetchone()[0]
            if count >= 48:
                exists = db.execute('SELECT 1 FROM audio_upload_parts WHERE user_id=? AND upload_id=? AND part=?', (uid, upload_id, part)).fetchone()
                if not exists:
                    raise PracticeError('待提交的录音较多，请稍后重试。', 429)
            db.execute('''INSERT INTO audio_upload_parts VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (user_id, upload_id, part) DO UPDATE SET
                total=excluded.total, content=excluded.content, expires=excluded.expires''',
                (uid, upload_id, part, total, content, now+900))

    def uploaded_audio(self, uid, upload_id):
        with self.connect() as db:
            rows = db.execute('''SELECT part, total, content FROM audio_upload_parts
                WHERE user_id=? AND upload_id=? AND expires>? ORDER BY part''', (uid, UUID(upload_id), time.time())).fetchall()
        if not rows or any(part != index or total != len(rows) for index, (part, total, _) in enumerate(rows)):
            raise PracticeError('录音尚未上传完整，请重试。', 409)
        return base64.b64encode(b''.join(row[2] for row in rows)).decode('ascii')

    def delete_upload(self, uid, upload_id):
        with self.connect() as db:
            db.execute('DELETE FROM audio_upload_parts WHERE user_id=? AND upload_id=?', (uid, UUID(upload_id)))

    def clip_part(self, uid, sid, clip_id, offset):
        if offset < 0 or offset >= MAX_AUDIO_BYTES:
            raise PracticeError('录音位置无效。', 416)
        with self.connect() as db:
            row = db.execute('''SELECT substring(audio FROM ? FOR ?), octet_length(audio)
                FROM clips WHERE user_id=? AND sid=? AND clip_id=?''',
                (offset+1, CHUNK_BYTES, uid, sid, clip_id)).fetchone()
        if row is None:
            raise PracticeError('录音不存在。', 404)
        if not row[0]:
            raise PracticeError('录音位置无效。', 416)
        return row

    def history_page(self, uid, offset):
        if not 0 <= offset <= 1000000:
            raise PracticeError('记录位置无效。')
        records, size = [], 0
        with self.connect() as db:
            for row in db.execute('''SELECT document FROM records WHERE user_id=?
                    ORDER BY updated DESC, sid LIMIT 31 OFFSET ?''', (uid, offset)):
                size += len(row[0].encode('utf-8')) + 32
                if len(records) == 30 or (records and size > 3_900_000):
                    return {'records': records, 'next_offset': offset+len(records)}
                records.append(json.loads(row[0]))
        return {'records': records, 'next_offset': None}
