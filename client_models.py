"""Private browser model settings and practice state; owner credentials stay server-side."""
import os
import secrets
import threading
import time
from urllib.parse import urlsplit

from agent import AudioAssessor, PracticeEngine, PracticeError
from mock_exam import MockExamEngine


def validate_custom_host(base_url):
    host = urlsplit(base_url).hostname or ''
    allowed = {'api.openai.com', 'dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com', 'api.siliconflow.cn', 'api.siliconflow.com', 'openrouter.ai'}
    allowed.update(value.strip().lower() for value in os.environ.get('ALLOWED_MODEL_HOSTS', '').split(',') if value.strip())
    workspace = host.endswith('.cn-beijing.maas.aliyuncs.com') or host.endswith('.ap-southeast-1.maas.aliyuncs.com')
    if host not in allowed and not workspace:
        raise PracticeError('此模型接口域名尚未开放，请联系网站管理员添加。')


class ClientModels:
    def __init__(self, default):
        self.default = default
        self.custom = None
        self.before_default_request = None
        self.lock = threading.RLock()

    def current(self):
        with self.lock:
            return self.custom if self.custom is not None else self.default

    @property
    def enabled(self): return self.current().enabled

    @property
    def model(self): return self.current().model

    @property
    def base_url(self): return getattr(self.current(), 'base_url', 'https://api.openai.com/v1')

    def metadata(self):
        with self.lock:
            active = self.custom if self.custom is not None else self.default
            return {'scoring_enabled': active.enabled, 'model': active.model,
                    'base_url': getattr(active, 'base_url', 'https://api.openai.com/v1'),
                    'model_source': 'custom' if self.custom is not None else 'default',
                    'custom_configured': self.custom is not None,
                    'default_model': {'enabled': self.default.enabled, 'model': self.default.model}}

    def candidate(self, payload):
        source = payload.get('model_source', 'custom')
        if source == 'default':
            return self.default
        if source != 'custom':
            raise PracticeError('请选择网站默认模型或自己的 API。')
        with self.lock:
            previous = self.custom
            candidate = AudioAssessor(key=previous.key if previous else '',
                                      model=previous.model if previous else 'qwen3.8-omni-flash',
                                      base_url=previous.base_url if previous else 'https://dashscope.aliyuncs.com/compatible-mode/v1')
            # A blank field must never copy the site owner's key into a custom endpoint.
            candidate.configure(payload.get('api_key'), payload.get('model'), payload.get('base_url'))
            validate_custom_host(candidate.base_url)
            supplied_key = payload.get('api_key')
            if previous and candidate.base_url != previous.base_url and not (isinstance(supplied_key, str) and supplied_key.strip()):
                raise PracticeError('更换接口地址时，请重新输入这个接口对应的 API Key。')
            if not candidate.enabled:
                raise PracticeError('请输入自己的 API Key；网站默认密钥不会用于自定义接口。')
            return candidate

    def configure(self, payload):
        # Build a new provider before swapping it, so in-flight scoring keeps its provider.
        with self.lock:
            candidate = self.candidate(payload)
            self.custom = None if candidate is self.default else candidate

    def scored_provider(self):
        active = self.current()
        if active is self.default and active.enabled and self.before_default_request:
            self.before_default_request()
        return active

    def transcribe(self, *args, **kwargs): return self.scored_provider().transcribe(*args, **kwargs)

    def assess(self, *args, **kwargs): return self.scored_provider().assess(*args, **kwargs)


class ClientContext:
    def __init__(self, default):
        self.models = ClientModels(default)
        self.engine = PracticeEngine(self.models)
        self.mocks = MockExamEngine(self.engine.bank, self.models)
        self.touched = time.monotonic()

    def busy(self):
        with self.engine.lock, self.mocks.lock:
            return any(s.get('busy') for s in list(self.engine.sessions.values()) + list(self.mocks.sessions.values()))


class ClientRegistry:
    def __init__(self, default, limit=128, lifetime=21600):
        self.default, self.limit, self.lifetime = default, limit, lifetime
        self.clients = {}
        self.lock = threading.RLock()

    def get(self, token):
        with self.lock:
            now = time.monotonic()
            for identity, context in list(self.clients.items()):
                if now - context.touched > self.lifetime and not context.busy():
                    del self.clients[identity]
            if token not in self.clients:
                if len(self.clients) >= self.limit:
                    raise PracticeError('当前使用人数较多，请稍后重试。', 503)
                token = secrets.token_urlsafe(32)
                self.clients[token] = ClientContext(self.default)
            context = self.clients[token]
            context.touched = now
            return context, token
