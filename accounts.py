"""SQLite accounts, persistent sessions, practice history and original recordings."""
import base64
import copy
import hashlib
import hmac
import json
import secrets
import sqlite3
import threading
import time
import unicodedata
import uuid
from datetime import datetime, timezone
from contextlib import contextmanager
from pathlib import Path

from agent import PracticeError, decode_wav
from client_models import ClientContext


class AccountStore:
    lifetime = 7 * 86400
    integrity_error = sqlite3.IntegrityError
    record_limit = 4 * 1024 * 1024

    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.init_limits()
        with self.connect() as db:
            db.execute('PRAGMA journal_mode=WAL')
            db.executescript(self.schema)

    def init_limits(self):
        self.hash_slots = threading.BoundedSemaphore(4)
        self.attempt_lock = threading.Lock()
        self.attempts = {}

    schema = '''
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
                    display_name TEXT NOT NULL, salt BLOB NOT NULL, password_hash BLOB NOT NULL,
                    created REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS logins (
                    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    expires REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS records (
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    sid TEXT NOT NULL, document TEXT NOT NULL, updated REAL NOT NULL,
                    PRIMARY KEY(user_id,sid));
                CREATE TABLE IF NOT EXISTS clips (
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    sid TEXT NOT NULL, clip_id TEXT NOT NULL, audio BLOB NOT NULL,
                    metadata TEXT NOT NULL, saved REAL NOT NULL,
                    PRIMARY KEY(user_id,sid,clip_id));
                CREATE TABLE IF NOT EXISTS engine_states (
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    sid TEXT NOT NULL, mode TEXT NOT NULL, document TEXT NOT NULL,
                    updated REAL NOT NULL, PRIMARY KEY(user_id,sid));
                CREATE TABLE IF NOT EXISTS drawn (
                    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                    document TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS record_order ON records(user_id,updated DESC);
            '''

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=20)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        try:
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()

    def password_hash(self, password, salt):
        if not self.hash_slots.acquire(timeout=5):
            raise PracticeError('登录人数较多，请稍后重试。', 503)
        try:
            return hashlib.scrypt(password.encode('utf-8'), salt=salt, n=32768, r=8, p=3, maxmem=64*1024*1024)
        finally:
            self.hash_slots.release()

    @staticmethod
    def name(value):
        if not isinstance(value, str): raise PracticeError('请输入用户名。')
        display = unicodedata.normalize('NFKC', value).strip()
        if not 2 <= len(display) <= 40 or not all(c.isalnum() or c in '_-.' for c in display):
            raise PracticeError('用户名需为 2–40 个中文、字母、数字、下划线或短横线。')
        return display.casefold(), display

    def throttle(self, key, limit=12):
        with self.attempt_lock:
            now = time.time()
            self.attempts = {k: v for k, v in self.attempts.items() if now-v[0] < 600}
            window, count = self.attempts.get(key, (now, 0))
            if count >= limit: raise PracticeError('尝试次数较多，请稍后再登录。', 429)
            self.attempts[key] = (window, count+1)

    def register(self, username, password, peer='local'):
        self.throttle(('register', peer))
        name, display = self.name(username)
        if not isinstance(password, str) or not 8 <= len(password) <= 128:
            raise PracticeError('密码需为 8–128 个字符。')
        salt = secrets.token_bytes(16)
        digest = self.password_hash(password, salt)
        uid = uuid.uuid4().hex
        try:
            with self.connect() as db:
                db.execute('INSERT INTO users VALUES(?,?,?,?,?,?)', (uid,name,display,salt,digest,time.time()))
        except self.integrity_error:
            raise PracticeError('这个用户名已被使用，请换一个。', 409)
        return self.new_login({'id':uid, 'username':display})

    def login(self, username, password, peer='local'):
        name, _ = self.name(username)
        self.throttle(('login', peer, name))
        self.throttle(('login-ip', peer),60)
        if not isinstance(password, str) or len(password) > 128:
            raise PracticeError('用户名或密码不正确。', 401)
        with self.connect() as db:
            row = db.execute('SELECT * FROM users WHERE username=?', (name,)).fetchone()
        digest = self.password_hash(password, bytes(row['salt']) if row else b'\0'*16)
        if not row or not hmac.compare_digest(digest, bytes(row['password_hash'])):
            raise PracticeError('用户名或密码不正确。', 401)
        with self.attempt_lock:
            self.attempts.pop(('login',peer,name), None)
        return self.new_login({'id':row['id'], 'username':row['display_name']})

    def new_login(self, user):
        token = secrets.token_urlsafe(32)
        with self.connect() as db:
            db.execute('DELETE FROM logins WHERE expires<?', (time.time(),))
            db.execute('INSERT INTO logins VALUES(?,?,?)', (hashlib.sha256(token.encode()).hexdigest(),user['id'],time.time()+self.lifetime))
        return user, token

    def user(self, token):
        if not isinstance(token,str) or len(token)>100: return None
        with self.connect() as db:
            row = db.execute('SELECT u.id,u.display_name FROM logins l JOIN users u ON u.id=l.user_id WHERE l.token_hash=? AND l.expires>?', (hashlib.sha256(token.encode()).hexdigest(),time.time())).fetchone()
        return {'id':row['id'],'username':row['display_name']} if row else None

    def logout(self, token):
        if token:
            with self.connect() as db:
                db.execute('DELETE FROM logins WHERE token_hash=?', (hashlib.sha256(token.encode()).hexdigest(),))

    @staticmethod
    def identifier(value):
        if not isinstance(value,str) or not 1 <= len(value) <= 160 or any(c in value for c in '/\\\0'):
            raise PracticeError('记录标识无效。')
        return value

    def save_record(self, uid, document, authoritative=False):
        if not isinstance(document,dict): raise PracticeError('记录格式无效。')
        sid = self.identifier(document.get('id'))
        clean = {k:v for k,v in document.items() if k in ('id','mode','state','part','topic','question','answers','report','part2_result','date','selection')}
        encoded = json.dumps(clean, ensure_ascii=False)
        if len(encoded.encode('utf-8')) > self.record_limit:
            raise PracticeError('这条记录内容过大。', 413)
        with self.connect() as db:
            self.lock_record(db, uid)
            old = db.execute('SELECT document FROM records WHERE user_id=? AND sid=?',(uid,sid)).fetchone()
            previous = json.loads(old[0]) if old else {}
            if not authoritative and previous.get('report'):
                for key in ('report','state','answers','part2_result'):
                    if key in previous: clean[key] = previous[key]
            clean['date'] = previous.get('date') or clean.get('date') or datetime.now(timezone.utc).isoformat()
            db.execute('INSERT INTO records VALUES(?,?,?,?) ON CONFLICT(user_id,sid) DO UPDATE SET document=excluded.document,updated=excluded.updated', (uid,sid,json.dumps(clean,ensure_ascii=False),time.time()))

    def lock_record(self, db, uid):
        db.execute('BEGIN IMMEDIATE')

    def history(self, uid):
        with self.connect() as db:
            return [json.loads(r[0]) for r in db.execute('SELECT document FROM records WHERE user_id=? ORDER BY updated DESC',(uid,))]

    def clear_history(self, uid):
        with self.connect() as db:
            db.execute('DELETE FROM records WHERE user_id=?',(uid,))
            db.execute('DELETE FROM clips WHERE user_id=?',(uid,))
            db.execute('DELETE FROM engine_states WHERE user_id=?',(uid,))

    def save_clip(self, uid, payload):
        sid, clip = self.identifier(payload.get('session_id')), self.identifier(payload.get('clip_id'))
        encoded = payload.get('audio')
        if not isinstance(encoded,str) or len(encoded)>86*1024*1024: raise PracticeError('录音文件过大。',413)
        encoded, duration, _ = decode_wav(encoded, 1800, min_seconds=.01)
        audio = base64.b64decode(encoded)
        metadata = {'question':payload.get('question'), 'part':payload.get('part'), 'duration':duration}
        with self.connect() as db:
            db.execute('INSERT INTO clips VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,sid,clip_id) DO UPDATE SET audio=excluded.audio,metadata=excluded.metadata,saved=excluded.saved', (uid,sid,clip,audio,json.dumps(metadata,ensure_ascii=False),time.time()))

    def clips(self, uid, sid):
        with self.connect() as db:
            return [dict(json.loads(r['metadata']),sessionId=sid,clipId=r['clip_id'],savedAt=r['saved']*1000) for r in db.execute('SELECT clip_id,metadata,saved FROM clips WHERE user_id=? AND sid=? ORDER BY saved',(uid,sid))]

    def clip(self, uid, sid, clip):
        with self.connect() as db:
            row = db.execute('SELECT audio FROM clips WHERE user_id=? AND sid=? AND clip_id=?',(uid,sid,clip)).fetchone()
        if not row: raise PracticeError('录音不存在。',404)
        return bytes(row[0])

    def checkpoint(self, uid, context, sid, mode):
        engine = context.mocks if mode=='mock' else context.engine
        with engine.lock:
            if sid not in engine.sessions: return
            state = copy.deepcopy(engine.sessions[sid])
            public = engine.public(state)
            if mode=='mock':
                state['_saved_remaining'] = engine.remaining(state)
                if getattr(engine, 'cloud_clock', False):
                    state['_cloud_clock'] = True
        with self.connect() as db:
            db.execute('INSERT INTO engine_states VALUES(?,?,?,?,?) ON CONFLICT(user_id,sid) DO UPDATE SET document=excluded.document,updated=excluded.updated', (uid,sid,mode,json.dumps(state,ensure_ascii=False),time.time()))
            with context.engine.lock:
                db.execute('INSERT INTO drawn VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET document=excluded.document', (uid,json.dumps(context.engine.seen)))
        self.save_record(uid, public, authoritative=True)

    def restore(self, uid, context, sid=None, cloud=False):
        with self.connect() as db:
            seen = db.execute('SELECT document FROM drawn WHERE user_id=?',(uid,)).fetchone()
            if seen: context.engine.seen = {int(k):v for k,v in json.loads(seen[0]).items()}
            for mode, engine, limit in [('practice',context.engine,30),('mock',context.mocks,10)]:
                if sid is not None:
                    rows = db.execute('SELECT document FROM engine_states WHERE user_id=? AND mode=? AND sid=?',(uid,mode,sid))
                elif cloud:
                    continue
                else:
                    rows = db.execute('SELECT document FROM engine_states WHERE user_id=? AND mode=? ORDER BY updated DESC LIMIT ?',(uid,mode,limit))
                for row in rows:
                    state = json.loads(row[0]); state['busy'] = False
                    if mode=='mock':
                        if state['state'] not in ('paused','complete') and (not cloud or not state.get('_cloud_clock')):
                            state['resume_state'] = state['state']; state['state'] = 'paused'
                            state['remaining'] = state.pop('_saved_remaining',None); state['deadline'] = None
                        state['updated'] = engine.clock()
                    engine.sessions[state['id']] = state


class AccountRegistry:
    def __init__(self, default, store):
        self.default, self.store = default, store
        self.contexts = {}
        self.lock = threading.Lock()

    def get(self, uid):
        with self.lock:
            now = time.monotonic()
            for key, context in list(self.contexts.items()):
                if now-context.touched>21600 and not context.busy(): del self.contexts[key]
            if uid not in self.contexts:
                if len(self.contexts)>=128: raise PracticeError('当前使用人数较多，请稍后重试。',503)
                context = ClientContext(self.default)
                self.store.restore(uid, context)
                self.contexts[uid] = context
            self.contexts[uid].touched = now
            return self.contexts[uid]
