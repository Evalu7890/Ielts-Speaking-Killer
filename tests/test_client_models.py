import io
import json
import threading
import unittest
import tempfile
from pathlib import Path
from http.cookiejar import CookieJar
from http.server import ThreadingHTTPServer
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

from agent import AudioAssessor, PracticeEngine, PracticeError
from client_models import ClientModels, ClientRegistry
from server import Handler


BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1'


class ClientModelsTests(unittest.TestCase):
    def setUp(self):
        self.owner = AudioAssessor(key='owner-test-secret', model='qwen3.8-omni-flash', base_url=BASE)
        self.models = ClientModels(self.owner)

    def test_default_is_available_without_copying_owner_key_to_custom(self):
        self.assertTrue(self.models.enabled)
        self.assertIs(self.models.current(), self.owner)
        with self.assertRaisesRegex(PracticeError, '自己的 API Key'):
            self.models.configure({'model_source': 'custom', 'base_url': 'https://api.openai.com/v1', 'model': 'gpt-audio-1.5'})
        self.assertIs(self.models.current(), self.owner)

    def test_private_custom_key_and_return_to_owner_default(self):
        other = ClientModels(self.owner)
        self.models.configure({'model_source': 'custom', 'api_key': 'visitor-test-secret', 'base_url': BASE, 'model': 'qwen3-omni-flash'})
        self.assertEqual(self.models.current().key, 'visitor-test-secret')
        self.assertIs(other.current(), self.owner)
        before = self.models.current()
        self.models.configure({'model_source': 'custom', 'model': 'qwen3.8-omni-flash'})
        self.assertIsNot(before, self.models.current())
        self.assertEqual(before.model, 'qwen3-omni-flash', 'In-flight provider objects are not mutated')
        self.assertEqual(self.models.current().key, 'visitor-test-secret')
        self.models.configure({'model_source': 'default'})
        self.assertIsNone(self.models.custom)
        self.assertEqual(self.owner.key, 'owner-test-secret')

    def test_url_change_requires_a_new_key_and_unapproved_hosts_are_rejected(self):
        self.models.configure({'api_key': 'visitor-test-secret', 'base_url': BASE})
        previous = self.models.current()
        with self.assertRaisesRegex(PracticeError, '重新输入'):
            self.models.configure({'base_url': 'https://api.openai.com/v1'})
        for host in ('127.0.0.1', 'localhost', '169.254.169.254', 'unapproved.example'):
            with self.assertRaises(PracticeError):
                self.models.configure({'api_key': 'visitor-test-secret', 'base_url': 'https://' + host + '/v1'})
        self.assertIs(self.models.current(), previous)

    def test_testing_unsaved_settings_does_not_change_provider(self):
        candidate = self.models.candidate({'api_key': 'new-test-secret', 'base_url': BASE})
        self.assertEqual(candidate.key, 'new-test-secret')
        self.assertIs(self.models.current(), self.owner)
        selected = self.models.candidate({'model_source': 'default', 'base_url': 'https://unapproved.example/v1', 'api_key': 'malicious-placeholder'})
        self.assertIs(selected, self.owner, 'Default credentials never use a client-supplied endpoint')

    def test_registry_expires_private_settings_but_not_busy_scoring(self):
        registry = ClientRegistry(self.owner, limit=1, lifetime=10)
        context, token = registry.get(None)
        context.models.configure({'api_key': 'visitor-test-secret', 'base_url': BASE})
        context.touched -= 11
        context.engine.sessions['pending'] = {'busy': True}
        with self.assertRaises(PracticeError): registry.get(None)
        context.engine.sessions.clear()
        context.touched -= 11
        fresh, fresh_token = registry.get(None)
        self.assertNotEqual(token, fresh_token)
        self.assertIsNone(fresh.models.custom)


class MultiVisitorHTTPTests(unittest.TestCase):
    def setUp(self):
        self.owner = AudioAssessor(key='owner-http-test-secret', model='qwen3.8-omni-flash', base_url=BASE)
        class PrivateHandler(Handler):
            engine = PracticeEngine(self.owner)
            def log_message(self, *_): pass
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), PrivateHandler)
        self.directory = tempfile.TemporaryDirectory()
        self.server.database_path = Path(self.directory.name)/'accounts.sqlite3'
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = 'http://127.0.0.1:' + str(self.server.server_port)
        self.a = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
        self.b = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
        _, self.login_cookie = self.request(self.a,'/api/auth/register',{'username':'visitor-a','password':'test-password-a'})
        self.request(self.b,'/api/auth/register',{'username':'visitor-b','password':'test-password-b'})

    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join()
        self.directory.cleanup()

    def request(self, visitor, path='/api/config', body=None):
        req = Request(self.url + path, data=json.dumps(body).encode() if body is not None else None, headers={'Content-Type': 'application/json', 'X-Practice-Client': '1'})
        with visitor.open(req, timeout=5) as response:
            result = json.load(response)
            cookie = response.headers.get('Set-Cookie', '')
        self.assertNotIn('owner-http-test-secret', json.dumps(result))
        self.assertNotIn('visitor-http-test-secret', json.dumps(result))
        return result, cookie

    def test_config_is_private_and_practice_and_mock_answers_are_isolated(self):
        default, cookie = self.request(self.a)
        self.assertEqual(default['model_source'], 'default')
        self.assertTrue(default['scoring_enabled'])
        self.assertIn('HttpOnly', self.login_cookie); self.assertIn('SameSite=Strict', self.login_cookie)
        custom, _ = self.request(self.a, body={'model_source': 'custom', 'api_key': 'visitor-http-test-secret', 'model': 'qwen3-omni-flash', 'base_url': BASE})
        self.assertEqual(custom['model_source'], 'custom')
        other, _ = self.request(self.b)
        self.assertEqual(other['model_source'], 'default')
        self.assertEqual(other['model'], 'qwen3.8-omni-flash')
        for path, payload in (('/api/sessions', {'part': 1}), ('/api/mock', {})):
            session, _ = self.request(self.a, path, payload)
            fetched, _ = self.request(self.a, path + '/' + session['id'])
            self.assertEqual(fetched['id'], session['id'])
            with self.assertRaises(HTTPError) as denied: self.request(self.b, path + '/' + session['id'])
            self.assertEqual(denied.exception.code, 404)
            if path == '/api/sessions':
                with self.assertRaises(HTTPError) as denied_next:
                    self.request(self.b, path + '/' + session['id'] + '/next', {'question_id':session['question']['id'], 'request_id':'private-next'})
                self.assertEqual(denied_next.exception.code, 404)
        restored, _ = self.request(self.a, body={'model_source': 'default'})
        self.assertEqual(restored['model_source'], 'default')
        self.assertEqual(self.owner.key, 'owner-http-test-secret')

    def test_connection_test_routes_to_selected_key_without_saving_it(self):
        response = io.BytesIO(b'{"choices":[{"message":{"content":"{\\"ok\\":true}"},"finish_reason":"stop"}]}')
        with patch('agent.urlopen', return_value=response) as remote:
            result, _ = self.request(self.a, '/api/config/test', {'model_source': 'custom', 'api_key': 'visitor-http-test-secret', 'base_url': BASE, 'model': 'qwen3.8-omni-flash'})
        self.assertTrue(result['ok']); self.assertFalse(result['audio_tested'])
        self.assertEqual(remote.call_args.args[0].get_header('Authorization'), 'Bearer visitor-http-test-secret')
        self.assertEqual(self.request(self.a)[0]['model_source'], 'default')


if __name__ == '__main__': unittest.main()
