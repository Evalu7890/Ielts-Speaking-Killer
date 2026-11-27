"""Vercel entry point for the existing speaking practice API."""
import io
import ipaddress
import os
import threading
from email.message import Message
from types import SimpleNamespace

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool

from agent import PracticeEngine, PracticeError
from cloud_accounts import CloudAccounts
from server import Handler, ROOT


class VercelHandler(Handler):
    cloud = True
    engine = PracticeEngine()
    cloud_store = None
    store_lock = threading.Lock()

    def __init__(self, request, body):
        query = request.url.query
        self.path = request.scope.get('raw_path', b'').decode('ascii') or request.url.path
        if query:
            self.path += '?' + query
        self.command = request.method
        self.server = SimpleNamespace(server_port=443)
        self.headers = Message()
        for key, value in request.headers.items():
            if key != 'content-length':
                self.headers[key] = value
        self.headers['Content-Length'] = str(len(body))
        peer = request.headers.get('x-vercel-forwarded-for') if os.getenv('VERCEL') else None
        try:
            peer = str(ipaddress.ip_address(peer))
        except ValueError:
            peer = request.client.host if request.client else 'unknown'
        self.client_address = (peer, 0)
        self.rfile = io.BytesIO(body)
        self.wfile = io.BytesIO()
        self.response_headers = []
        self.status = 500

    def accounts(self):
        cls = type(self)
        with cls.store_lock:
            if cls.cloud_store is None:
                url = os.getenv('DATABASE_URL') or os.getenv('POSTGRES_URL')
                if not url:
                    raise PracticeError('网站的云端数据库还没有连接。', 503)
                cls.cloud_store = CloudAccounts(url)
        return cls.cloud_store

    def send_response(self, code, message=None):
        self.status = code

    def send_header(self, key, value):
        self.response_headers.append((key, value))

    def end_headers(self):
        pass


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
# The assets mount is promoted to Vercel's CDN during the build.
app.mount('/assets', StaticFiles(directory=ROOT/'web'/'assets'), name='assets')


def dispatch(request, body):
    try:
        handler = VercelHandler(request, body)
        if request.method == 'GET':
            handler.do_GET()
        else:
            handler.do_POST()
    except Exception as exc:
        print(f'Cloud request failed: {type(exc).__name__}')
        return JSONResponse({'error': '服务暂时无法完成请求，请稍后重试。'}, 503,
                            headers={'Cache-Control': 'no-store'})
    if handler.status < 400 and hasattr(handler, 'used_upload'):
        try:
            handler.accounts().delete_upload(handler.auth_user['id'], handler.used_upload)
        except Exception:
            pass  # Any remaining chunks will expire.
    return Response(handler.wfile.getvalue(), status_code=handler.status, headers=dict(handler.response_headers))


@app.api_route('/{path:path}', methods=['GET', 'POST'], include_in_schema=False)
async def site(request: Request):
    body = await request.body() if request.method == 'POST' else b''
    if len(body) > 4_000_000:
        return JSONResponse({'error': '请求过大，请重新提交录音。'}, 413)
    return await run_in_threadpool(dispatch, request, body)
