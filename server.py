"""Speaking app: local by default, explicitly configured HTTPS origin for deployment."""
import argparse
import json
import mimetypes
import os
import threading
import sqlite3
from contextlib import ExitStack
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs, unquote

ROOT = Path(__file__).resolve().parent


def load_env():
    path = ROOT / ".env"
    if path.exists():
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                if key.strip() in ("OPENAI_API_KEY", "OPENAI_AUDIO_MODEL", "OPENAI_BASE_URL", "ALLOWED_MODEL_HOSTS", "PUBLIC_ORIGIN", "APP_HOST", "PORT", "IELTS_DATABASE_PATH"):
                    os.environ.setdefault(key.strip(), value.strip().strip("\"'"))


load_env()
from agent import AudioAssessor, PracticeEngine, PracticeError
from mock_exam import MockExamEngine
from native_speech import NativeSpeech
from client_models import ClientRegistry
from accounts import AccountStore, AccountRegistry


class Handler(BaseHTTPRequestHandler):
    engine = None
    mock_engine = None
    native_speech = NativeSpeech()
    client_lock = threading.Lock()
    server_version = "SpeakingPractice/1.0"
    cloud = False

    def log_message(self, fmt, *args):
        # Do not log request bodies, keys, audio, or transcripts.
        print(f"{self.log_date_time_string()} {fmt % args}")

    def send_json(self, data, status=200):
        if self.command == 'POST' and status < 400 and getattr(self, 'auth_user', None) and isinstance(data, dict) and data.get('id'):
            path = urlsplit(self.path).path.strip('/').split('/')
            mode = 'mock' if len(path)>1 and path[1]=='mock' else 'practice'
            ids = {data['id']}
            if len(path)==4: ids.add(path[2])
            for sid in ids: self.accounts().checkpoint(self.auth_user['id'], self.client_context, sid, mode)
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        if getattr(self, 'client_cookie', None):
            self.send_header('Set-Cookie', self.client_cookie)
        self.end_headers()
        self.wfile.write(raw)

    def public_origins(self):
        values = os.environ.get('PUBLIC_ORIGIN','').split(',')
        if self.cloud:
            for key in ('VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL'):
                if os.environ.get(key):
                    values.append('https://' + os.environ[key])
        runtime = ROOT/'tmp'/'public-share'/'origin.json'
        try:
            if runtime.exists() and runtime.stat().st_size<4096:
                values.append(json.loads(runtime.read_text(encoding='utf-8')).get('origin',''))
        except (OSError,ValueError,AttributeError): pass
        origins = set()
        for value in values:
            if not isinstance(value,str): continue
            try: parsed = urlsplit(value.strip())
            except ValueError: continue
            if parsed.scheme=='https' and parsed.hostname and not parsed.username and not parsed.password and parsed.path in ('','/') and not parsed.query and not parsed.fragment:
                origins.add('https://'+parsed.netloc)
        return origins

    def check_origin(self):
        hosts = {f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"}
        public = self.public_origins()
        allowed_hosts = hosts | {urlsplit(o).netloc for o in public}
        if self.headers.get("Host") not in allowed_hosts:
            raise PracticeError("网站地址不在允许列表中。", 403)
        origin = self.headers.get("Origin")
        if origin and (origin not in ({"http://" + h for h in hosts} | public)
                       or (self.cloud and urlsplit(origin).netloc != self.headers.get('Host'))):
            raise PracticeError("请求来源不允许。", 403)

    def config(self):
        return {"bank": self.engine.bank["counts"], "source": self.engine.bank["source"], "rubric_version": "1.0", **self.client_context.models.metadata()}

    def accounts(self):
        with self.client_lock:
            if not hasattr(self.server, 'accounts'):
                path = getattr(self.server, 'database_path', None) or os.environ.get('IELTS_DATABASE_PATH') or ROOT/'data'/'speaking.sqlite3'
                self.server.accounts = AccountStore(path)
                self.server.account_clients = AccountRegistry(type(self).engine.assessor, self.server.accounts)
        return self.server.accounts

    def auth_token(self):
        name = f'ielts_login_{self.server.server_port}'
        cookie = SimpleCookie()
        try: cookie.load(self.headers.get('Cookie', ''))
        except CookieError: pass
        return cookie[name].value if name in cookie else None

    def login_cookie(self, token):
        self.client_cookie = f'ielts_login_{self.server.server_port}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={self.accounts().lifetime if token else 0}'
        public = self.public_origins()
        if self.headers.get('Origin') in public or self.headers.get('Host') in {urlsplit(o).netloc for o in public}:
            self.client_cookie += '; Secure'

    def bind_client(self):
        self.auth_user = self.accounts().user(self.auth_token())
        if not self.auth_user: raise PracticeError('请先登录。',401)
        uid = self.auth_user['id']
        if self.cloud:
            parts = urlsplit(self.path).path.strip('/').split('/')
            is_engine = len(parts) > 1 and parts[1] in ('sessions', 'mock')
            if self.command == 'POST' and (is_engine or parts == ['api', 'config'] or parts == ['api', 'history', 'clear']):
                self.request_scope.enter_context(self.accounts().account_operation(uid))
            if not is_engine and (len(parts) < 2 or parts[1] != 'config'):
                return
            sid = parts[2] if is_engine and len(parts) >= 3 else None
            self.client_context = self.accounts().load_context(uid, self.engine.assessor, sid=sid)
        else:
            self.client_context = self.server.account_clients.get(uid)
        self.engine = self.client_context.engine

    def mocks(self):
        return self.client_context.mocks

    def do_GET(self):
        try:
            self.check_origin()
            path = urlsplit(self.path).path
            if path == '/api/health':
                return self.send_json({'ok':True, 'auth_required':True, 'bank':self.engine.bank['counts'], 'rubric_version':'1.0'})
            if path == '/api/auth/me':
                return self.send_json({'user':self.accounts().user(self.auth_token()), 'cloud': self.cloud})
            if path.startswith('/api/'):
                self.bind_client()
            if path == '/api/history':
                if self.cloud:
                    offset = int(parse_qs(urlsplit(self.path).query).get('offset', ['0'])[0])
                    return self.send_json(self.accounts().history_page(self.auth_user['id'], offset))
                return self.send_json({'records':self.accounts().history(self.auth_user['id'])})
            if path == '/api/recordings':
                sid = parse_qs(urlsplit(self.path).query).get('session_id',[''])[0]
                return self.send_json({'clips':self.accounts().clips(self.auth_user['id'],sid)})
            components = [unquote(c) for c in path.strip('/').split('/')]
            if len(components)==4 and components[:2]==['api','recordings']:
                if self.cloud:
                    offset = int(parse_qs(urlsplit(self.path).query).get('offset', ['0'])[0])
                    raw, total = self.accounts().clip_part(self.auth_user['id'],components[2],components[3],offset)
                else:
                    raw = self.accounts().clip(self.auth_user['id'],components[2],components[3])
                self.send_response(200)
                self.send_header('Content-Type','audio/wav')
                self.send_header('Content-Length',str(len(raw)))
                self.send_header('Cache-Control','no-store')
                self.send_header('X-Content-Type-Options','nosniff')
                if self.cloud:
                    self.send_header('X-Recording-Length',str(total))
                self.end_headers(); self.wfile.write(raw); return
            if path in ("/index.html", "/web", "/web/", "/web/index.html"):
                self.send_response(302)
                self.send_header("Location", "/")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if path == "/api/config":
                return self.send_json(self.config())
            if path == "/api/topics":
                return self.send_json({"part1": self.engine.bank["part1"], "part2": self.engine.bank["part2"]})
            if path == "/api/voices":
                return self.send_json({"voices": self.native_speech.installed_voices(refresh=True)})
            if path.startswith("/api/sessions/"):
                with self.engine.lock:
                    return self.send_json(self.engine.public(self.engine.get(path.rsplit("/", 1)[-1])))
            if path.startswith("/api/mock/"):
                engine = self.mocks()
                with engine.lock:
                    return self.send_json(engine.public(engine.get(path.rsplit("/", 1)[-1])))
            allowed = {"/": "index.html", "/boot.js": "boot.js", "/app.js": "app.js", "/styles.css": "styles.css", "/recorder-worklet.js": "recorder-worklet.js", "/audio.mjs": "audio.mjs", "/mock-exam.js": "mock-exam.js", "/mock-audio.mjs": "mock-audio.mjs", "/assets/speaking-photo-4343205.jpg": "assets/speaking-photo-4343205.jpg", "/assets/speaking-doodle-pink.png": "assets/speaking-doodle-pink.png"}
            allowed.update({"/handdrawn.mjs": "handdrawn.mjs", "/vendor/rough.esm.js": "vendor/rough.esm.js", "/assets/fonts/PatrickHand-Regular.woff2": "assets/fonts/PatrickHand-Regular.woff2", "/assets/fonts/LXGWWenKaiGBLite-Regular.woff2": "assets/fonts/LXGWWenKaiGBLite-Regular.woff2"})
            allowed['/assets/login-doodles.png'] = 'assets/login-doodles.png'
            allowed.update({'/entry.js':'entry.js','/account.mjs':'account.mjs'})
            if path not in allowed:
                raise PracticeError("页面不存在。", 404)
            file = ROOT / "web" / allowed[path]
            raw = file.read_bytes()
            self.send_response(200)
            mime = "text/javascript" if file.suffix in (".js", ".mjs") else "font/woff2" if file.suffix == ".woff2" else mimetypes.guess_type(file)[0] or "application/octet-stream"
            self.send_header("Content-Type", mime + ("; charset=utf-8" if mime.startswith("text/") else ""))
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'")
            self.end_headers()
            self.wfile.write(raw)
        except PracticeError as exc:
            self.send_json({"error": str(exc)}, exc.status)

        except (OSError, ValueError, sqlite3.DatabaseError):
            self.send_json({'error':'读取未完成，请稍后重试。'},500)

    def do_POST(self):
        with ExitStack() as scope:
            self.request_scope = scope
            self.dispatch_post()

    def dispatch_post(self):
        try:
            self.check_origin()
            if self.headers.get("X-Practice-Client") != "1":
                raise PracticeError("缺少客户端请求标记。", 403)
            path = urlsplit(self.path).path
            length = int(self.headers.get("Content-Length", "0"))
            limit = 96*1024*1024 if path=='/api/recordings' else 16384 if path.startswith('/api/auth/') else 42*1024*1024
            if not 0 < length <= limit:
                raise PracticeError("请求为空或过大。", 413)
            if "application/json" not in self.headers.get("Content-Type", ""):
                raise PracticeError("请使用 JSON 请求。", 415)
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict):
                raise PracticeError("请求格式无效。")
            if path in ('/api/auth/register','/api/auth/login'):
                operation = self.accounts().register if path.endswith('register') else self.accounts().login
                user, token = operation(payload.get('username'),payload.get('password'),self.client_address[0])
                self.login_cookie(token)
                return self.send_json({'user':user, 'cloud': self.cloud},201 if path.endswith('register') else 200)
            if path == '/api/auth/logout':
                self.accounts().logout(self.auth_token()); self.login_cookie('')
                return self.send_json({'ok':True})
            self.bind_client()
            if self.cloud and path == '/api/recordings/upload-part':
                self.accounts().upload_part(self.auth_user['id'], payload)
                return self.send_json({'ok': True})
            if self.cloud and 'audio_upload' in payload:
                self.used_upload = payload['audio_upload']
                payload['audio'] = self.accounts().uploaded_audio(self.auth_user['id'], self.used_upload)
            if path == '/api/history':
                self.accounts().save_record(self.auth_user['id'],payload.get('record'))
                return self.send_json({'ok':True})
            if path == '/api/history/clear':
                self.accounts().clear_history(self.auth_user['id'])
                return self.send_json({'ok':True})
            if path == '/api/recordings':
                self.accounts().save_clip(self.auth_user['id'],payload)
                return self.send_json({'ok':True})
            if path == "/api/speech":
                return self.send_json(self.native_speech.synthesize(payload.get("voice_id"), payload.get("text")))
            if path == "/api/config":
                self.client_context.models.configure(payload)
                if self.cloud:
                    self.accounts().save_model(self.auth_user['id'], self.client_context.models)
                return self.send_json(self.config())
            if path == '/api/config/test':
                candidate = self.client_context.models.candidate(payload)
                if self.cloud and candidate is self.client_context.models.default and candidate.enabled:
                    self.accounts().score_quota(self.auth_user['id'])
                return self.send_json(candidate.test_connection())
            if path == "/api/sessions":
                return self.send_json(self.engine.create(payload.get("part"), payload.get("followup", "none"), payload.get("topic_id")), 201)
            if path == "/api/mock":
                return self.send_json(self.mocks().create(), 201)
            components = path.strip("/").split("/")
            if len(components) == 4 and components[:2] == ["api", "mock"]:
                sid, action = components[2:]
                engine = self.mocks()
                if action in ("ready", "tick", "answer", "pause", "resume"):
                    return self.send_json(getattr(engine, action)(sid, payload))
                if action in ("retry", "discard"):
                    return self.send_json(getattr(engine, action)(sid))
            if len(components) == 4 and components[:2] == ["api", "sessions"]:
                sid, action = components[2:]
                if action == "answer":
                    return self.send_json(self.engine.answer(sid, payload))
                if action == "next":
                    return self.send_json(self.engine.next_question(sid, payload))
                if action == "cancel":
                    return self.send_json(self.engine.cancel(sid))
                if action in ("end", "retry"):
                    return self.send_json(self.engine.end(sid, retry=action == "retry"))
                if action == "part3":
                    return self.send_json(self.engine.continue_part3(sid), 201)
            raise PracticeError("接口不存在。", 404)
        except PracticeError as exc:
            self.send_json({"error": str(exc)}, exc.status)
        except (ValueError, TypeError, KeyError, AttributeError):
            self.send_json({"error": "请求格式无效。"}, 400)
        except Exception:
            self.send_json({"error": "处理未完成，回答如已提交可刷新查看或重新评估。"}, 500)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=int(os.environ.get('PORT','8765')))
    parser.add_argument("--host", default=os.environ.get('APP_HOST','127.0.0.1'))
    args = parser.parse_args()
    Handler.engine = PracticeEngine()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"IELTS Speaking Practice: http://127.0.0.1:{args.port}")
    print("Audio scoring: " + ("configured" if Handler.engine.assessor.enabled else "not configured; open Settings to connect"))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
