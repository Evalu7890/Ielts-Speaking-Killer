import io
import json
import os
import threading
import unittest
from http.server import ThreadingHTTPServer
from http.cookiejar import CookieJar
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

from agent import AudioAssessor, PracticeEngine, PracticeError, qwen_audio_segments
from test_agent import wav
import base64
import wave
from server import Handler


BASE_URL = "https://test-workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"


class ModelSettingsTests(unittest.TestCase):
    def setUp(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "", "OPENAI_AUDIO_MODEL": "gpt-audio-1.5", "OPENAI_BASE_URL": "https://api.openai.com/v1"}):
            self.assessor = AudioAssessor()

    def response(self):
        return io.BytesIO(json.dumps({"choices": [{"finish_reason": "stop", "message": {"content": '{"transcript":"Original answer"}'}}]}).encode())

    def test_bailian_default_without_a_model_name_matches_its_endpoint(self):
        for address in ('https://dashscope.aliyuncs.com/compatible-mode/v1', BASE_URL,
                        'https://test-workspace.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'):
            with self.subTest(address=address), patch.dict(os.environ, {'OPENAI_BASE_URL':address}, clear=True):
                provider = AudioAssessor()
                self.assertEqual(provider.model, 'qwen3.8-omni-flash')
                self.assertEqual(provider.base_url, address)

    def test_explicit_models_are_kept_and_blank_model_uses_provider_default(self):
        with patch.dict(os.environ, {'OPENAI_BASE_URL':BASE_URL,'OPENAI_AUDIO_MODEL':'qwen3-omni-flash'}, clear=True):
            self.assertEqual(AudioAssessor().model, 'qwen3-omni-flash')
            self.assertEqual(AudioAssessor(model='qwen3.8-omni-flash').model, 'qwen3.8-omni-flash')
        with patch.dict(os.environ, {'OPENAI_BASE_URL':BASE_URL,'OPENAI_AUDIO_MODEL':'  '}, clear=True):
            self.assertEqual(AudioAssessor().model, 'qwen3.8-omni-flash')
        with patch.dict(os.environ, {'OPENAI_BASE_URL':'https://api.openai.com/v1'}, clear=True):
            self.assertEqual(AudioAssessor().model, 'gpt-audio-1.5')

    def test_workspace_url_routes_audio_and_key_to_bailian(self):
        key = "sk-ws-local-placeholder-not-a-real-key"
        self.assessor.configure(key, "qwen3.8-omni-flash", BASE_URL + "/")
        answers = [{"id": "one", "question": {"text": "Why?"}, "audio": "AAAA"}]
        with patch("agent.urlopen", return_value=self.response()) as remote:
            result = self.assessor.call("Return JSON.", answers)
        request = remote.call_args.args[0]
        payload = json.loads(request.data)
        self.assertEqual(request.full_url, BASE_URL + "/chat/completions")
        self.assertEqual(request.get_header("Authorization"), "Bearer " + key)
        self.assertEqual(payload["messages"][1]["content"][1]["input_audio"]["data"], "data:audio/wav;base64,AAAA")
        self.assertEqual(payload["model"], "qwen3.8-omni-flash")
        self.assertEqual(payload["modalities"], ["text"])
        self.assertEqual(payload["reasoning_effort"], "none")
        self.assertFalse(payload["stream"])
        self.assertNotIn("audio", payload)
        self.assertEqual(result["transcript"], "Original answer")

    def test_openai_keeps_raw_audio_and_original_endpoint(self):
        self.assessor.configure("sk-local-placeholder", None)
        with patch("agent.urlopen", return_value=self.response()) as remote:
            self.assessor.call("Return JSON.", [{"id": "one", "question": {}, "audio": "AAAA"}])
        request = remote.call_args.args[0]
        payload = json.loads(request.data)
        self.assertEqual(request.full_url, "https://api.openai.com/v1/chat/completions")
        self.assertEqual(payload["messages"][1]["content"][1]["input_audio"]["data"], "AAAA")
        self.assertNotIn("reasoning_effort", payload)
        self.assertNotIn("response_format", payload)

    def test_legacy_qwen_uses_stream_and_assembles_only_answer_text(self):
        self.assessor.configure('sk-test-placeholder', 'qwen3-omni-flash', BASE_URL)
        events = [
            {'choices': [{'index': 0, 'delta': {'reasoning_content': 'Do not include hidden reasoning'}}]},
            {'choices': [{'index': 0, 'delta': {'content': '{"transcript":'}}]},
            {'choices': [{'index': 0, 'delta': {'content': '"Original answer"}'}}]},
            {'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]},
            {'choices': [], 'usage': {'total_tokens': 25}},
        ]
        stream = b''.join(b'data: ' + json.dumps(event).encode() + b'\n\n' for event in events) + b'data: [DONE]\n\n'
        with patch('agent.urlopen', return_value=io.BytesIO(stream)) as remote:
            result = self.assessor.call('Return JSON.', [{'id': 'one', 'question': {}, 'audio': 'AAAA'}])
        payload = json.loads(remote.call_args.args[0].data)
        self.assertTrue(payload['stream'])
        self.assertFalse(payload['enable_thinking'])
        self.assertNotIn('response_format', payload)
        self.assertEqual(result, {'transcript': 'Original answer'})

    def test_interrupted_or_truncated_qwen_stream_is_not_a_valid_report(self):
        self.assessor.configure('sk-test-placeholder', 'qwen3.5-omni-flash', BASE_URL)
        for finish in (None, 'length'):
            event = {'choices': [{'delta': {'content': '{"ok":true}'}, 'finish_reason': finish}]}
            with patch('agent.urlopen', return_value=io.BytesIO(b'data: ' + json.dumps(event).encode() + b'\n\ndata: [DONE]\n')), self.assertRaises(PracticeError):
                self.assessor.call('Return JSON.', [])

    def test_old_omni_multi_answer_limit_is_explained_before_a_billable_call(self):
        self.assessor.configure('sk-test-placeholder', 'qwen3-omni-flash', BASE_URL)
        with patch('agent.urlopen') as remote, self.assertRaisesRegex(PracticeError, '单段音频.*qwen3.8'):
            self.assessor.call('Return JSON.', [{'id': 'a', 'question': {}, 'audio': 'AAAA'}, {'id': 'b', 'question': {}, 'audio': 'AAAA'}])
        remote.assert_not_called()

    def test_large_wav_is_split_without_losing_samples(self):
        original = wav(200, rate=24000)
        segments = qwen_audio_segments(original)
        self.assertEqual(len(segments), 2)
        samples = 0
        for encoded, offset in segments:
            self.assertLess(len(encoded), 9_000_000)
            self.assertEqual(offset, samples / 24000)
            with wave.open(io.BytesIO(base64.b64decode(encoded))) as audio:
                self.assertEqual(audio.getframerate(), 24000)
                samples += audio.getnframes()
        self.assertEqual(samples, 200 * 24000)

    def test_provider_error_has_safe_error_code_and_request_id(self):
        self.assessor.configure('sk-do-not-echo-this', 'qwen3.8-omni-flash', BASE_URL)
        body = {'error': {'code': 'InvalidApiKey', 'message': 'secret sk-do-not-echo-this'}, 'request_id': 'request-123'}
        error = HTTPError(BASE_URL, 401, 'Unauthorized', {}, io.BytesIO(json.dumps(body).encode()))
        with patch('agent.urlopen', side_effect=error), self.assertRaises(PracticeError) as caught:
            self.assessor.call('Return JSON.', [])
        self.assertIn('InvalidApiKey', str(caught.exception))
        self.assertIn('request-123', str(caught.exception))
        self.assertNotIn('sk-do-not-echo-this', str(caught.exception))

    def test_bad_url_does_not_replace_saved_key_or_model(self):
        self.assessor.configure("sk-original-placeholder", "qwen3.8-omni-flash", BASE_URL)
        for invalid in ("", "workspace.aliyuncs.com", "http://example.com/v1", "https://user:secret@example.com/v1", "https://example.com/v1?key=secret", "https://example.com/v1#fragment", "https://example.com/has space", "https://example.com:bad/v1", None, 42):
            if invalid is None:
                continue  # None means retain the existing address.
            with self.subTest(url=invalid), self.assertRaises(PracticeError):
                self.assessor.configure("sk-replacement-placeholder", "another-model", invalid)
            self.assertEqual((self.assessor.key, self.assessor.model, self.assessor.base_url), ("sk-original-placeholder", "qwen3.8-omni-flash", BASE_URL))
        self.assessor.configure(None, None)
        self.assertEqual(self.assessor.base_url, BASE_URL)

    def test_full_completion_url_is_not_appended_twice(self):
        self.assessor.configure(None, None, BASE_URL + "/chat/completions")
        self.assertEqual(self.assessor.base_url, BASE_URL)

    def test_environment_base_url_is_loaded(self):
        with patch.dict(os.environ, {"OPENAI_BASE_URL": BASE_URL}):
            self.assertEqual(AudioAssessor().base_url, BASE_URL)

    def test_auth_failure_mentions_address_instead_of_only_key(self):
        self.assessor.configure("sk-local-placeholder", None, BASE_URL)
        error = HTTPError(BASE_URL, 401, "Unauthorized", {}, io.BytesIO())
        with patch("agent.urlopen", side_effect=error), self.assertRaisesRegex(PracticeError, "API Key.*接口地址"):
            self.assessor.call("Return JSON.", [])


class ModelSettingsHTTPTests(unittest.TestCase):
    def test_config_round_trip_returns_url_but_never_key(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "", "OPENAI_BASE_URL": "https://api.openai.com/v1"}):
            assessor = AudioAssessor()

        class SettingsHandler(Handler):
            engine = PracticeEngine(assessor)

            def log_message(self, *_):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), SettingsHandler)
        import tempfile
        from pathlib import Path
        directory = tempfile.TemporaryDirectory()
        server.database_path = Path(directory.name)/'accounts.sqlite3'
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        opener = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
        url = f"http://127.0.0.1:{server.server_port}/api/config"
        try:
            registration=Request(f'http://127.0.0.1:{server.server_port}/api/auth/register',data=json.dumps({'username':'settings-user','password':'settings-password'}).encode(),headers={'Content-Type':'application/json','X-Practice-Client':'1'})
            with opener.open(registration,timeout=15) as response: response.read()
            body = json.dumps({"api_key": "sk-ws-local-placeholder", "model": "qwen3.8-omni-flash", "base_url": BASE_URL}).encode()
            request = Request(url, data=body, headers={"Content-Type": "application/json", "X-Practice-Client": "1"})
            with opener.open(request, timeout=5) as response:
                config = json.load(response)
            self.assertEqual(config["base_url"], BASE_URL)
            self.assertTrue(config["scoring_enabled"])
            self.assertNotIn("api_key", config)
            self.assertNotIn("sk-ws-local-placeholder", json.dumps(config))
            with opener.open(url, timeout=5) as response:
                self.assertEqual(json.load(response)["base_url"], BASE_URL)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()
            directory.cleanup()


if __name__ == "__main__":
    unittest.main()
