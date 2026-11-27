import base64
import json
import subprocess
import unittest
from types import SimpleNamespace

from agent import PracticeError
from native_speech import NativeSpeech, SCRIPT
from test_agent import wav


class NativeSpeechTests(unittest.TestCase):
    def service(self):
        calls = []
        voices = [{'name': 'Microsoft Zira Desktop', 'lang': 'en-US', 'gender': 'female'}, {'name': 'Chinese', 'lang': 'zh-CN', 'gender': 'female'}]

        def run(command, **kwargs):
            payload = json.loads(kwargs['input'])
            calls.append((command, kwargs, payload))
            response = voices if payload['action'] == 'voices' else {'audio': wav(), 'mime_type': 'audio/wav'}
            return SimpleNamespace(returncode=0, stdout=json.dumps(response).encode())

        return NativeSpeech(runner=run, platform='nt'), calls

    def test_real_gender_metadata_and_locale_filter(self):
        service, calls = self.service()
        voices = service.installed_voices()
        self.assertEqual(len(voices), 1)
        self.assertEqual(voices[0]['gender'], 'female')
        self.assertEqual(voices[0]['lang'], 'en-US')
        self.assertEqual(len(calls), 1)
        service.installed_voices()
        self.assertEqual(len(calls), 1)

    def test_speech_is_cached_and_text_never_becomes_executable_code(self):
        service, calls = self.service()
        voice = service.installed_voices()[0]
        text = 'A question? "; this is literal speech, not code.'
        sound = service.synthesize(voice['id'], text)
        self.assertTrue(base64.b64decode(sound['audio']).startswith(b'RIFF'))
        self.assertEqual(calls[-1][2]['text'], text)
        script = base64.b64decode(calls[-1][0][-1]).decode('utf-16-le')
        self.assertEqual(script, SCRIPT)
        self.assertNotIn(text, script)
        service.synthesize(voice['id'], text)
        self.assertEqual(len(calls), 2)

    def test_missing_voice_invalid_text_and_timeouts(self):
        service, _ = self.service()
        voice = service.installed_voices()[0]
        for text in ('', ' ' * 2, 'x' * 1801, None):
            with self.assertRaises(PracticeError): service.synthesize(voice['id'], text)
        with self.assertRaises(PracticeError): service.synthesize('missing', 'Question?')
        def timeout(*args, **kwargs): raise subprocess.TimeoutExpired('powershell', 20)
        with self.assertRaises(PracticeError): NativeSpeech(runner=timeout, platform='nt').installed_voices()
        self.assertEqual(NativeSpeech(platform='posix').installed_voices(), [])

    def test_downloaded_voice_refresh_uses_modern_provider_and_actual_gender(self):
        inventory = []
        calls = []
        def run(command, **kwargs):
            payload = json.loads(kwargs['input'])
            calls.append(payload)
            response = inventory if payload['action'] == 'voices' else {'audio': wav()}
            return SimpleNamespace(returncode=0, stdout=json.dumps(response).encode())
        service = NativeSpeech(runner=run, platform='nt')
        self.assertEqual(service.installed_voices(), [])
        inventory.append({'name': 'Microsoft David', 'lang': 'en-US', 'gender': 'male', 'provider': 'winrt', 'native_id': 'installed-system-voice'})
        self.assertEqual(service.installed_voices(), [], 'Cached inventory changes only on refresh')
        voice = service.installed_voices(refresh=True)[0]
        self.assertEqual(voice['gender'], 'male')
        self.assertNotIn('native_id', voice, 'System voice handles stay on the server')
        service.synthesize(voice['id'], 'Question?')
        self.assertEqual(calls[-1]['provider'], 'winrt')
        self.assertEqual(calls[-1]['native_id'], 'installed-system-voice')
        inventory.clear()
        self.assertEqual(service.installed_voices(refresh=True), [])
        with self.assertRaises(PracticeError): service.synthesize(voice['id'], 'Question?')

    def test_invalid_modern_voices_are_not_advertised(self):
        inventory = [
            {'name': 'Missing handle', 'lang': 'en-US', 'gender': 'male', 'provider': 'winrt'},
            {'name': 'Unknown gender', 'lang': 'en-US', 'gender': 'unknown', 'provider': 'winrt', 'native_id': 'handle'},
            {'name': 'Unknown provider', 'lang': 'en-US', 'gender': 'male', 'provider': 'external'},
        ]
        service = NativeSpeech(runner=lambda *a, **kw: SimpleNamespace(returncode=0, stdout=json.dumps(inventory).encode()), platform='nt')
        self.assertEqual(service.installed_voices(), [])


if __name__ == '__main__': unittest.main()
