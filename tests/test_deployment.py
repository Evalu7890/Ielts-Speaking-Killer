import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from agent import PracticeError
from server import Handler


class DeploymentOriginTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.root_patch = patch('server.ROOT', self.root)
        self.root_patch.start()
        self.env_patch = patch.dict(os.environ, {'PUBLIC_ORIGIN': ''})
        self.env_patch.start()
        self.handler = object.__new__(Handler)
        self.handler.server = SimpleNamespace(server_port=8765)
        self.handler.headers = {'Host': 'localhost:8765', 'Origin': 'http://localhost:8765'}
        self.handler.accounts = lambda: SimpleNamespace(lifetime=604800)

    def tearDown(self):
        self.env_patch.stop()
        self.root_patch.stop()
        self.temp.cleanup()

    def test_local_access_and_cookie_remain_valid(self):
        self.handler.check_origin()
        self.handler.login_cookie('test-token')
        self.assertIn('HttpOnly; SameSite=Strict', self.handler.client_cookie)
        self.assertNotIn('; Secure', self.handler.client_cookie)

    def test_configured_public_origin_accepts_https_and_sets_secure_cookie(self):
        os.environ['PUBLIC_ORIGIN'] = 'https://speaking.example'
        self.handler.headers = {'Host': 'speaking.example', 'Origin': 'https://speaking.example'}
        self.handler.check_origin()
        self.handler.login_cookie('test-token')
        self.assertTrue(self.handler.client_cookie.endswith('; Secure'))
        self.handler.headers.pop('Origin')
        self.handler.login_cookie('')
        self.assertIn('Max-Age=0; Secure', self.handler.client_cookie)

    def test_foreign_hosts_and_cross_site_origins_are_rejected(self):
        os.environ['PUBLIC_ORIGIN'] = 'https://speaking.example'
        for headers in (
            {'Host': 'unconfigured.example'},
            {'Host': 'speaking.example', 'Origin': 'https://evil.example'},
            {'Host': 'speaking.example', 'Origin': 'http://speaking.example'},
            {'Host': 'speaking.example.evil.example'},
        ):
            with self.subTest(headers=headers):
                self.handler.headers = headers
                with self.assertRaises(PracticeError) as error:
                    self.handler.check_origin()
                self.assertEqual(error.exception.status, 403)

    def test_runtime_tunnel_origin_is_explicit_and_can_change_without_restart(self):
        origin_file = self.root/'tmp'/'public-share'/'origin.json'
        origin_file.parent.mkdir(parents=True)
        origin_file.write_text(json.dumps({'origin': 'https://first.trycloudflare.com'}), encoding='utf-8')
        self.assertEqual(self.handler.public_origins(), {'https://first.trycloudflare.com'})
        origin_file.write_text(json.dumps({'origin': 'https://second.trycloudflare.com'}), encoding='utf-8')
        self.assertEqual(self.handler.public_origins(), {'https://second.trycloudflare.com'})

    def test_invalid_public_origin_configuration_never_opens_access(self):
        os.environ['PUBLIC_ORIGIN'] = 'http://plain.example,https://user:secret@bad.example,https://path.example/private,https://[invalid'
        origin_file = self.root/'tmp'/'public-share'/'origin.json'
        origin_file.parent.mkdir(parents=True)
        for value in (['unexpected'], {'origin': 123}, {'origin': None}):
            origin_file.write_text(json.dumps(value), encoding='utf-8')
            self.assertEqual(self.handler.public_origins(), set())


if __name__ == '__main__':
    unittest.main()
