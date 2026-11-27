import base64
import copy
import io
import json
import random
import socket
import ssl
import threading
import unittest
import wave
from pathlib import Path
from http.server import ThreadingHTTPServer
from http.cookiejar import CookieJar
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.request import HTTPCookieProcessor, Request, build_opener, urlopen

from agent import AudioAssessor, PracticeEngine, PracticeError, ROOT, decode_wav, validate_report
from server import Handler


def wav(seconds=1, rate=16000):
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as f:
        f.setnchannels(1); f.setsampwidth(2); f.setframerate(rate)
        f.writeframes(b'\0\0' * int(seconds * rate))
    return base64.b64encode(stream.getvalue()).decode('ascii')


def model_report(answers, bands=(7, 7, 6, 6)):
    text = 'Yesterday I go to the library. I like reading because it helps me relax.'
    return {
        'input': {'audio_actually_analyzed': True, 'audio_quality': 'usable', 'task_type': 'spontaneous_response', 'transcript_kind': 'verbatim'},
        'criteria': {k: {'band': b, 'confidence': 'medium', 'band_range': None, 'rationale': 'Supported by observed evidence.', 'limitations': ['Sample is limited.'], 'evidence': [{'source': 'audio' if k in ('FC', 'P') else 'transcript', 'quote': '' if k in ('FC', 'P') else 'Yesterday I go to the library.', 'observation': 'Observed feature.', 'impact': 'Limits range.', 'start_seconds': 2.5, 'end_seconds': 3.4}]} for k, b in zip(('FC', 'LR', 'GRA', 'P'), bands)},
        'transcripts': [{'answer_id': a['id'], 'text': a.get('transcript') or text} for a in answers],
        'overall': {'display_band': 9}, 'limitations': [], 'priority_feedback': [{'criterion': 'GRA', 'original': 'Yesterday I go to the library.', 'issue': 'Past tense.', 'suggested_revision': 'Yesterday I went to the library.', 'practice': 'Tell a past event.'}], 'next_step': 'Try again.',
    }


class FakeAssessor:
    enabled = True
    model = 'fake-audio-model'

    def __init__(self, followup=None, stop=False, failure=False):
        self.calls = []; self.followup = followup; self.stop = stop; self.failure = failure

    def assess(self, answers, part, scope, followup=False):
        self.calls.append((copy.deepcopy(answers), part, scope, followup))
        if self.failure:
            raise PracticeError('Provider failed.', 502)
        return validate_report(model_report(answers), answers, part, scope), self.followup

    def transcribe(self, answer):
        return ('stop', True) if self.stop else (answer.get('transcript') or 'I think it is useful.', False)


class ScoringTests(unittest.TestCase):
    def answer(self, audio=True):
        return {'id': 'a1', 'audio': wav() if audio else None, 'transcript': 'Yesterday I go to the library. I like reading because it helps me relax.', 'transcript_kind': 'verbatim'}

    def test_four_equal_weights_and_server_owned_total(self):
        answers = [self.answer()]; r = validate_report(model_report(answers), answers, 2, 'single_answer')
        self.assertEqual(r['overall']['raw_mean'], 6.5)
        self.assertEqual(r['overall']['display_band'], 6.5)
        self.assertFalse(r['overall']['is_official_result'])
        self.assertIsNone(r['criteria']['P']['evidence'][0]['start_seconds'])

    def test_ties_round_up(self):
        answers = [self.answer()]; r = validate_report(model_report(answers, (7, 7, 6, 5)), answers, 1, 'single_answer')
        self.assertEqual(r['overall']['raw_mean'], 6.25)
        self.assertEqual(r['overall']['display_band'], 6.5)

    def test_text_does_not_generate_audio_scores(self):
        answers = [self.answer(False)]; r = validate_report(model_report(answers), answers, 1, 'single_answer')
        self.assertIsNone(r['criteria']['FC']['band']); self.assertIsNone(r['criteria']['P']['band'])
        self.assertEqual(r['criteria']['LR']['band'], 7)
        self.assertIsNone(r['overall']['display_band']); self.assertFalse(r['input']['audio_actually_analyzed'])

    def test_unheard_audio_or_missing_dimension_leaves_overall_empty(self):
        answers = [self.answer()]; m = model_report(answers); m['input']['audio_actually_analyzed'] = False
        self.assertIsNone(validate_report(m, answers, 2, 'single_answer')['overall']['display_band'])
        m = model_report(answers); m['criteria']['P']['band'] = None
        self.assertIsNone(validate_report(m, answers, 2, 'single_answer')['overall']['display_band'])

    def test_cleaned_text_and_read_aloud_do_not_claim_spontaneous_ability(self):
        answers = [self.answer(False)]; answers[0]['transcript_kind'] = 'corrected'
        r = validate_report(model_report(answers), answers, 1, 'single_answer')
        self.assertTrue(all(c['band'] is None for c in r['criteria'].values()))
        answers = [self.answer()]; m = model_report(answers); m['input']['task_type'] = 'read_aloud'
        r = validate_report(m, answers, 2, 'single_answer')
        self.assertEqual(r['criteria']['P']['band'], 6); self.assertIsNone(r['criteria']['LR']['band'])

    def test_pronunciation_requires_audio_evidence(self):
        answers = [self.answer()]; m = model_report(answers); m['criteria']['P']['evidence'][0]['source'] = 'transcript'
        r = validate_report(m, answers, 1, 'single_answer')
        self.assertIsNone(r['criteria']['P']['band']); self.assertIsNone(r['overall']['raw_mean'])

    def test_invalid_band_or_shape_fails_gracefully(self):
        answers = [self.answer()]
        for value in (0, 10, 6.5, True):
            m = model_report(answers); m['criteria']['FC']['band'] = value
            with self.assertRaises(PracticeError): validate_report(m, answers, 1, 'single_answer')
        m = model_report(answers); m['criteria']['LR']['evidence'] = None
        with self.assertRaises(PracticeError): validate_report(m, answers, 1, 'single_answer')

    def test_fabricated_text_quote_is_not_used(self):
        answers = [self.answer()]; m = model_report(answers)
        m['criteria']['LR']['evidence'][0]['quote'] = 'I never said this.'
        m['priority_feedback'][0]['original'] = 'I never said this.'
        r = validate_report(m, answers, 1, 'single_answer')
        self.assertIsNone(r['criteria']['LR']['band']); self.assertFalse(r['priority_feedback'])

    def test_original_text_cannot_be_replaced_by_provider_rewrite(self):
        answers = [self.answer(False)]; m = model_report(answers)
        m['transcripts'][0]['text'] = 'I never said this.'
        m['criteria']['LR']['evidence'][0]['quote'] = 'I never said this.'
        r = validate_report(m, answers, 1, 'single_answer')
        self.assertEqual(r['transcripts'][0]['text'], answers[0]['transcript'])
        self.assertIsNone(r['criteria']['LR']['band'])

    def test_complete_fluency_needs_audio_evidence(self):
        answers = [self.answer()]; m = model_report(answers)
        m['criteria']['FC']['evidence'][0]['source'] = 'transcript'
        r = validate_report(m, answers, 1, 'single_answer')
        self.assertIsNone(r['criteria']['FC']['band'])

    def test_no_key_no_fake_scores_or_network(self):
        a = AudioAssessor(); a.key = ''
        with patch('agent.urlopen') as request:
            r, followup = a.assess([self.answer()], 2, 'single_answer')
        request.assert_not_called(); self.assertIsNone(followup)
        self.assertTrue(r['input']['audio_available']); self.assertFalse(r['input']['audio_actually_analyzed'])
        self.assertTrue(all(c['band'] is None for c in r['criteria'].values()))

    def test_adapter_sends_original_audio_with_text_output(self):
        a = AudioAssessor(key='sk-local-test-only', model='gpt-audio-1.5', base_url='https://api.openai.com/v1')
        answer = self.answer(); answer['question'] = {'text': 'What do you enjoy?'}
        response = io.BytesIO(json.dumps({'choices': [{'finish_reason': 'stop', 'message': {'content': '{"transcript":"test"}'}}]}).encode())
        with patch('agent.urlopen', return_value=response) as request:
            result = a.call('Test system instruction.', [answer])
        payload = json.loads(request.call_args.args[0].data)
        self.assertEqual(payload['modalities'], ['text']); self.assertNotIn('response_format', payload)
        self.assertEqual(payload['messages'][1]['content'][1]['input_audio']['data'], answer['audio'])
        self.assertEqual(payload['messages'][1]['content'][1]['input_audio']['format'], 'wav')
        self.assertEqual(result['transcript'], 'test')

    def test_adapter_rejects_truncated_or_non_json_output(self):
        a = AudioAssessor(); a.key = 'sk-local-test-only'
        for finish, content in (('length', '{}'), ('stop', 'not JSON')):
            response = io.BytesIO(json.dumps({'choices': [{'finish_reason': finish, 'message': {'content': content}}]}).encode())
            with patch('agent.urlopen', return_value=response):
                with self.assertRaises(PracticeError): a.call('Test.', [])

    def test_connection_errors_explain_timeout_dns_and_certificate_failures(self):
        assessor = AudioAssessor(); assessor.key = 'local-test-placeholder'
        answer = self.answer(); answer['question'] = {'text': 'A question?'}
        errors = ((TimeoutError(), '120'), (URLError(socket.gaierror(-2, 'DNS failed')), 'DNS'), (URLError(ssl.SSLCertVerificationError(1, 'certificate failed')), '证书'), (URLError(ConnectionResetError()), '连接中断'))
        for error, expected in errors:
            with self.subTest(error=type(error).__name__), patch('agent.urlopen', side_effect=error):
                with self.assertRaises(PracticeError) as caught:
                    assessor.call('Test.', [answer])
                self.assertIn(expected, str(caught.exception))

    def test_aggregate_assessment_has_a_longer_timeout_without_fabricating_scores(self):
        assessor = AudioAssessor(); assessor.key = 'local-test-placeholder'
        answer = self.answer(); answer['question'] = {'text': 'A question?'}
        with patch('agent.urlopen', side_effect=TimeoutError()) as request:
            with self.assertRaises(PracticeError) as caught:
                assessor.call('Test.', [answer, {**answer, 'id': 'a2'}])
        self.assertEqual(request.call_args.kwargs['timeout'], 300)
        self.assertIn('300', str(caught.exception))


class FlowTests(unittest.TestCase):
    def setUp(self):
        self.provider = FakeAssessor()
        self.engine = PracticeEngine(self.provider, random.Random(1))

    def submit(self, session, text='I think it is useful.', **extra):
        return self.engine.answer(session['id'], {'question_id': session['question']['id'], 'transcript': text, **extra})

    def test_part1_random_questions_continue_without_model_calls_until_end(self):
        self.provider.followup = 'Why?'
        s = self.engine.create(1)
        seen = set()
        with patch.object(self.provider, 'transcribe', side_effect=AssertionError('Part 1 must not wait for transcription')):
            for _ in range(5):
                seen.add(s['question']['id'])
                s = self.submit(s, '', audio=wav())
                self.assertEqual(s['state'], 'awaiting_answer')
                self.assertNotIn(s['question']['id'], seen)
                self.assertIsNone(s['report']); self.assertFalse(self.provider.calls)
        s = self.engine.end(s['id'])
        self.assertEqual(s['state'], 'complete'); self.assertFalse(s['followup_used'])
        self.assertEqual(len(s['answers']), 5)
        self.assertEqual(len(self.provider.calls), 1)
        self.assertEqual(self.provider.calls[0][2], 'part_session')
        self.assertEqual(len(self.provider.calls[0][0]), 5)
        self.assertTrue(all(a['question']['topic'] for a in self.provider.calls[0][0]))

    def test_legacy_adaptive_option_does_not_trigger_per_question_grading(self):
        self.provider.followup = 'Can you give an example?'
        s = self.engine.create(1, 'adaptive'); s = self.submit(s)
        self.assertEqual(s['state'], 'awaiting_answer'); self.assertFalse(s['followup_used']); self.assertIsNone(s['report'])
        s = self.submit(s); self.assertFalse(self.provider.calls)
        s = self.engine.end(s['id'])
        self.assertEqual(s['state'], 'complete'); self.assertEqual(len(s['answers']), 2)
        self.assertFalse(self.provider.calls[-1][3]); self.assertEqual(self.provider.calls[-1][2], 'part_session')

    def test_selected_part1_topic_waits_for_end_button_after_all_questions(self):
        topic = self.engine.bank['part1'][8]
        self.provider.followup = 'Why?'
        s = self.engine.create(1, 'adaptive', topic_id=topic['id'])
        self.assertEqual(s['topic']['id'], topic['id']); self.assertTrue(s['topic_practice'])
        self.assertEqual(s['selection'], 'topic'); self.assertEqual(s['progress']['total'], len(topic['questions']))
        for i, question in enumerate(topic['questions']):
            self.assertEqual(s['question']['id'], question['id'])
            self.assertEqual(s['progress']['current'], i + 1)
            self.assertFalse(self.provider.calls)
            s = self.submit(s)
            if i < len(topic['questions']) - 1:
                self.assertEqual(s['state'], 'awaiting_answer'); self.assertIsNone(s['report'])
        self.assertEqual(s['state'], 'awaiting_end'); self.assertIsNone(s['report']); self.assertFalse(self.provider.calls)
        with self.assertRaises(PracticeError): self.submit(s)
        s = self.engine.end(s['id'])
        self.assertEqual(s['state'], 'complete'); self.assertFalse(s['followup_used'])
        self.assertEqual(len(self.provider.calls), 1)
        self.assertEqual(s['report']['sample_scope'], 'part_session')

    def test_selected_part1_can_end_early_and_grade_only_answered_questions(self):
        s = self.engine.create(1, topic_id='p1-03'); s = self.submit(s)
        self.assertFalse(self.provider.calls)
        s = self.engine.end(s['id'])
        self.assertEqual(s['state'], 'complete'); self.assertEqual(len(s['answers']), 1)
        self.assertEqual(len(self.provider.calls[-1][0]), 1)
        self.assertEqual(s['report']['sample_scope'], 'part_session')

    def test_part1_text_stop_excluded_from_score(self):
        s = self.engine.create(1, topic_id='p1-03'); s = self.submit(s)
        s = self.submit(s, '结束')
        self.assertEqual(s['state'], 'complete'); self.assertEqual(len(s['answers']), 1)

    def test_invalid_topic_never_falls_back_to_random_draw(self):
        for part, topic in ((1, 'p2-01'), (2, 'p1-01'), (3, 'missing'), (1, ''), (2, [])):
            with self.assertRaises(PracticeError): self.engine.create(part, topic_id=topic)
        self.assertEqual(len(self.engine.sessions), 0)

    def test_part2_clip_then_same_topic_part3(self):
        s = self.engine.create(2); original = s['topic']['id']
        s = self.submit(s, '', audio=wav(120.01))
        self.assertEqual(s['state'], 'awaiting_part3_choice'); self.assertEqual(s['answers'][0]['duration'], 120)
        self.assertTrue(s['warnings']); self.assertTrue(s['can_continue_part3'])
        self.assertIsNone(s['report']); self.assertEqual(len(self.provider.calls), 0)
        with self.assertRaises(PracticeError): self.submit(s)
        p3 = self.engine.continue_part3(s['id'])
        self.assertEqual(p3['part'], 3); self.assertEqual(p3['topic']['id'], original)
        self.assertEqual(p3['progress']['current'], 1)
        self.assertEqual(p3['part2_result']['answers'][0]['duration'], 120)
        self.assertEqual(p3['part2_result']['report']['status'], 'assessed')

    def test_decline_part3_ends_and_grades_part2_exactly_once(self):
        s = self.submit(self.engine.create(2), '', audio=wav())
        self.assertEqual(len(self.provider.calls), 0)
        s = self.engine.end(s['id'])
        self.assertEqual(s['state'], 'complete'); self.assertEqual(s['report']['part'], 2)
        self.assertEqual(s['report']['status'], 'assessed'); self.assertFalse(s['can_continue_part3'])
        self.engine.end(s['id']); self.assertEqual(len(self.provider.calls), 1)
        with self.assertRaises(PracticeError): self.engine.continue_part3(s['id'])

    def test_cannot_retry_grade_while_continuation_choice_is_pending(self):
        s = self.submit(self.engine.create(2))
        with self.assertRaises(PracticeError): self.engine.end(s['id'], retry=True)
        self.assertEqual(self.engine.get(s['id'])['state'], 'awaiting_part3_choice')
        self.assertEqual(len(self.provider.calls), 0)

    def test_continuation_choice_is_consumed_once_and_retains_part2_feedback(self):
        s = self.submit(self.engine.create(2))
        p3 = self.engine.continue_part3(s['id'])
        retried = self.engine.continue_part3(s['id'])
        self.assertEqual(retried['id'], p3['id']); self.assertEqual(len(self.provider.calls), 1)
        p3 = self.submit(p3); p3 = self.engine.end(p3['id'])
        self.assertEqual(p3['report']['part'], 3)
        self.assertEqual(p3['part2_result']['report']['part'], 2)
        self.assertEqual(p3['part2_result']['topic']['id'], p3['topic']['id'])

    def test_part3_sequential_questions_no_intermediate_grade(self):
        s = self.engine.create(3, topic_id='p2-03')
        source = self.engine.bank['part2'][2]['part3']
        for i, q in enumerate(source):
            self.assertEqual(s['question']['id'], q['id'])
            self.assertEqual(len(self.provider.calls), 0)
            s = self.submit(s)
            if i < len(source) - 1: self.assertIsNone(s['report'])
        self.assertEqual(s['state'], 'complete'); self.assertEqual(len(self.provider.calls), 1)
        self.assertEqual(len(s['answers']), len(source)); self.assertEqual(s['report']['sample_scope'], 'part_session')

    def test_part3_button_end_grades_completed_answers(self):
        s = self.submit(self.engine.create(3)); s = self.engine.end(s['id'])
        self.assertEqual(s['state'], 'complete'); self.assertEqual(len(s['answers']), 1)
        self.assertEqual(len(self.provider.calls), 1)

    def test_manual_part3_next_never_transcribes_or_grades_even_last_question(self):
        s = self.engine.create(3, topic_id='p2-03')
        with patch.object(self.provider, 'transcribe', side_effect=AssertionError('Manual Next must not call a model')):
            while s['state'] == 'awaiting_answer':
                s = self.submit(s, '', audio=wav(), manual_next=True)
                self.assertIsNone(s['report']); self.assertFalse(self.provider.calls)
        self.assertEqual(s['state'], 'awaiting_end')
        ended = self.engine.end(s['id'])
        self.assertEqual(ended['state'], 'complete'); self.assertEqual(len(self.provider.calls), 1)

    def test_cancel_retains_answers_without_triggering_assessment(self):
        s = self.submit(self.engine.create(1))
        cancelled = self.engine.cancel(s['id'])
        self.assertEqual(cancelled['state'], 'cancelled')
        self.assertEqual(len(cancelled['answers']), 1)
        self.assertIsNone(cancelled['report']); self.assertFalse(self.provider.calls)

    def test_manual_part2_scores_once_then_can_continue_same_topic(self):
        s = self.engine.create(2); topic_id = s['topic']['id']
        s = self.submit(s, '', audio=wav(), end_session=True, allow_part3=True)
        self.assertEqual(s['state'], 'complete'); self.assertTrue(s['can_continue_part3'])
        self.assertEqual(len(self.provider.calls), 1)
        child = self.engine.continue_part3(s['id'])
        self.assertEqual(child['part'], 3); self.assertEqual(child['topic']['id'], topic_id)
        self.assertEqual(len(self.provider.calls), 1, 'continuing must reuse the Part 2 report')
        self.assertEqual(child['part2_result']['report']['status'], 'assessed')

    def test_end_with_current_recording_retains_answer_without_next_question(self):
        for part, followup, topic_id in ((1, 'adaptive', None), (1, 'none', 'p1-03'), (2, 'none', None), (3, 'none', 'p2-03')):
            with self.subTest(part=part, topic_id=topic_id):
                provider = FakeAssessor(followup='Why?')
                engine = PracticeEngine(provider, random.Random(1))
                s = engine.create(part, followup, topic_id)
                first_question = s['question']['id']
                with patch.object(provider, 'transcribe', side_effect=AssertionError('Ending must skip next-question transcription')):
                    ended = engine.answer(s['id'], {'question_id': first_question, 'audio': wav(), 'end_session': True})
                self.assertEqual(ended['state'], 'complete')
                self.assertEqual(ended['question']['id'], first_question)
                self.assertEqual(ended['progress']['current'], 1)
                self.assertEqual(len(ended['answers']), 1)
                self.assertEqual(ended['answers'][0]['question']['id'], first_question)
                self.assertFalse(ended['followup_used'])
                self.assertFalse(ended['can_continue_part3'])
                self.assertEqual(len(provider.calls), 1)
                engine.end(s['id'])
                self.assertEqual(len(provider.calls), 1, 'Ending twice does not grade twice')

    def test_stop_only_ends_for_an_independent_command(self):
        s = self.engine.create(3); s = self.submit(s, 'People should stop wasting water.')
        self.assertEqual(s['state'], 'awaiting_answer')
        s = self.submit(s, '停止')
        self.assertEqual(s['state'], 'complete'); self.assertEqual(len(s['answers']), 1)

    def test_spoken_stop_not_in_scoring_sample(self):
        s = self.submit(self.engine.create(3)); self.provider.stop = True
        s = self.submit(s, '', audio=wav())
        self.assertEqual(s['state'], 'complete'); self.assertEqual(len(s['answers']), 1)

    def test_failure_keeps_answer_for_retry(self):
        self.provider.failure = True; s = self.submit(self.engine.create(2), '', audio=wav())
        s = self.engine.end(s['id'])
        self.assertEqual(s['report']['status'], 'input_error'); self.assertEqual(len(s['answers']), 1)
        self.provider.failure = False; s = self.engine.end(s['id'], retry=True)
        self.assertEqual(s['report']['status'], 'assessed'); self.assertEqual(len(s['answers']), 1)

    def test_empty_or_stale_answer_does_not_advance(self):
        s = self.engine.create(3)
        with self.assertRaises(PracticeError): self.submit(s, '')
        with self.assertRaises(PracticeError): self.engine.answer(s['id'], {'question_id': 'old', 'transcript': 'A reply.'})
        self.assertEqual(self.engine.get(s['id'])['index'], 0); self.assertFalse(self.engine.get(s['id'])['busy'])

    def test_concurrent_submission_is_rejected(self):
        s = self.engine.create(1); held = self.engine.begin_operation(s['id'])
        with self.assertRaises(PracticeError) as caught: self.submit(s)
        self.assertEqual(caught.exception.status, 409); self.engine.finish_operation(held)

    def test_random_draw_avoids_recent_repeats(self):
        seen = set()
        for _ in range(12):
            s = self.engine.create(1); self.assertNotIn(s['question']['id'], seen)
            seen.add(s['question']['id']); self.engine.end(s['id'])

    def test_source_counts_links_and_appendix_boundary(self):
        bank = self.engine.bank
        self.assertEqual(list(bank['counts'].values()), [46, 309, 77, 435])
        self.assertEqual(len({q['id'] for t in bank['part2'] for q in t['part3']}), 435)
        self.assertEqual(len(bank['part2'][-1]['part3']), 6)
        self.assertFalse(any('注：' in p for t in bank['part2'] for p in t['cue_points']))
        self.assertTrue(all(t['source_page'] and t['prompt'].startswith('Describe ') for t in bank['part2']))


class AudioTests(unittest.TestCase):
    def test_actual_wave_frames_control_time_not_client_claim(self):
        audio, seconds, clipped = decode_wav(wav(120.01), 120)
        self.assertEqual(seconds, 120); self.assertTrue(clipped)
        with wave.open(io.BytesIO(base64.b64decode(audio))) as f: self.assertEqual(f.getnframes(), 120 * 16000)

    def test_invalid_and_short_audio(self):
        for value in ('not base64!', base64.b64encode(b'not a wave').decode(), wav(.1)):
            with self.assertRaises(PracticeError): decode_wav(value)


class HTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        Handler.engine = PracticeEngine(FakeAssessor())
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        import tempfile
        cls.directory = tempfile.TemporaryDirectory()
        cls.server.database_path = Path(cls.directory.name)/'accounts.sqlite3'
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True); cls.thread.start()
        cls.url = 'http://127.0.0.1:' + str(cls.server.server_port)
        cls.opener = build_opener(HTTPCookieProcessor(CookieJar()))
        request=Request(cls.url+'/api/auth/register',data=json.dumps({'username':'http-test','password':'http-test-password'}).encode(),headers={'Content-Type':'application/json','X-Practice-Client':'1'})
        with cls.opener.open(request,timeout=15) as response: response.read()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown(); cls.server.server_close(); cls.thread.join()
        cls.directory.cleanup()

    def request(self, path, body=None, headers=None):
        defaults = {'Content-Type': 'application/json', 'X-Practice-Client': '1'}
        defaults.update(headers or {})
        return self.opener.open(Request(self.url + path, data=json.dumps(body).encode() if body is not None else None, headers=defaults), timeout=5)

    def test_application_and_json_api(self):
        with self.request('/') as response:
            html = response.read().decode()
            self.assertIn('Ielts Speak Killer.', html); self.assertNotIn('胡卜讲外语 · 用户提供的题库', html)
            self.assertIn('id="score-practice"', html)
            self.assertNotIn('id="text-answer"', html)
            self.assertIn("frame-ancestors 'none'", response.headers['Content-Security-Policy'])
        with self.request('/audio.mjs') as response: self.assertIn('javascript', response.headers['Content-Type'])
        with self.request('/api/config') as response: self.assertNotIn('api_key', json.load(response))
        with self.request('/api/sessions', {'part': 3}) as response: s = json.load(response)
        with self.request(f"/api/sessions/{s['id']}/answer", {'question_id': s['question']['id'], 'transcript': 'I think this is useful.'}) as response:
            self.assertEqual(json.load(response)['progress']['answered'], 1)

    def test_part2_choice_api_branches(self):
        for continue_part3 in (False, True):
            with self.request('/api/sessions', {'part': 2}) as response: s = json.load(response)
            with self.request(f"/api/sessions/{s['id']}/answer", {'question_id': s['question']['id'], 'transcript': 'I enjoy reading books.'}) as response:
                pending = json.load(response)
                self.assertEqual(pending['state'], 'awaiting_part3_choice'); self.assertIsNone(pending['report'])
            action = 'part3' if continue_part3 else 'end'
            with self.request(f"/api/sessions/{s['id']}/{action}", {}) as response:
                result = json.load(response)
                if continue_part3:
                    self.assertEqual(result['part'], 3); self.assertEqual(result['topic']['id'], s['topic']['id'])
                else:
                    self.assertEqual(result['state'], 'complete'); self.assertEqual(result['report']['part'], 2)

    def test_next_route_skips_without_audio_and_retries_exactly_once(self):
        for part in (1, 2, 3):
            with self.request('/api/sessions', {'part':part}) as response: s = json.load(response)
            payload = {'question_id':s['question']['id'], 'request_id':'next-route'}
            with self.request(f"/api/sessions/{s['id']}/next", payload) as response: next_state = json.load(response)
            self.assertNotEqual(next_state['question']['id'], s['question']['id'])
            self.assertEqual(next_state['state'], 'awaiting_answer')
            self.assertEqual(next_state['answers'], [])
            self.assertIsNone(next_state['report'])
            with self.request(f"/api/sessions/{s['id']}/next", payload) as response:
                self.assertEqual(json.load(response), next_state)

    def test_page_entry_and_startup_assets(self):
        for entry in ('/index.html', '/web', '/web/', '/web/index.html'):
            with self.request(entry) as response:
                self.assertEqual(response.geturl(), self.url + '/')
                self.assertIn('text/html', response.headers['Content-Type'])
        with self.request('/boot.js') as response:
            self.assertIn('javascript', response.headers['Content-Type'])
            self.assertIn("window.location.protocol === 'file:'", response.read().decode())
        with self.request('/') as response:
            markup = response.read().decode()
            self.assertIn('href="./styles.css"', markup)
            self.assertIn('src="./entry.js"', markup)
            self.assertLess(markup.index('src="./boot.js"'), markup.index('src="./entry.js"'))
            self.assertIn('src="./assets/speaking-doodle-pink.png"', markup)
        with self.request('/assets/speaking-doodle-pink.png') as response:
            self.assertEqual(response.headers['Content-Type'], 'image/png')
            self.assertTrue(response.read().startswith(b'\x89PNG'))
        with self.request('/assets/speaking-photo-4343205.jpg') as response:
            self.assertEqual(response.headers['Content-Type'], 'image/jpeg')
            self.assertTrue(response.read().startswith(b'\xff\xd8\xff'))

    def test_selected_topic_api_for_all_three_parts(self):
        for part, topic_id in ((1, 'p1-09'), (2, 'p2-12'), (3, 'p2-12')):
            with self.request('/api/sessions', {'part': part, 'topic_id': topic_id}) as response:
                s = json.load(response)
            self.assertEqual(s['topic']['id'], topic_id); self.assertEqual(s['selection'], 'topic')
            self.assertEqual(s['part'], part)
            source = next(t for t in Handler.engine.bank['part1' if part == 1 else 'part2'] if t['id'] == topic_id)
            if part == 2:
                self.assertEqual(s['question']['text'], source['prompt'])
                self.assertEqual(s['question']['cue_points'], source['cue_points'])
                with self.request(f"/api/sessions/{s['id']}/answer", {'question_id': s['question']['id'], 'audio': wav()}) as response: s = json.load(response)
                self.assertEqual(s['state'], 'awaiting_part3_choice')
                with self.request(f"/api/sessions/{s['id']}/end", {}) as response: s = json.load(response)
                self.assertEqual(s['report']['part'], 2)
            else:
                self.assertEqual(s['question']['id'], source['questions' if part == 1 else 'part3'][0]['id'])
                with self.request(f"/api/sessions/{s['id']}/answer", {'question_id': s['question']['id'], 'transcript': 'I enjoy it.'}) as response: s = json.load(response)
                self.assertEqual(s['topic']['id'], topic_id)
                self.assertEqual(s['progress']['current'], 2)
                with self.request(f"/api/sessions/{s['id']}/end", {}) as response: self.assertEqual(json.load(response)['state'], 'complete')
        with self.assertRaises(HTTPError) as caught: self.request('/api/sessions', {'part': 1, 'topic_id': 'p2-12'})
        self.assertEqual(caught.exception.code, 400)

    def test_mock_api_pause_resume_and_restart(self):
        for path in ('/mock-exam.js', '/mock-audio.mjs'):
            with self.request(path) as response: self.assertIn('javascript', response.headers['Content-Type'])
        with self.request('/api/mock', {}) as response:
            s = json.load(response); self.assertEqual(response.status, 201)
        with self.request(f"/api/mock/{s['id']}/ready", {'revision': s['revision']}) as response: s = json.load(response)
        with self.request(f"/api/mock/{s['id']}/answer", {'revision': s['revision'], 'question_id': 'name', 'audio': wav()}) as response: s = json.load(response)
        self.assertEqual(s['phase'], 'part1')
        with self.request(f"/api/mock/{s['id']}/ready", {'revision': s['revision']}) as response: s = json.load(response)
        with self.request(f"/api/mock/{s['id']}/pause", {'revision': s['revision'], 'question_id': s['question']['id'], 'audio': wav()}) as response: s = json.load(response)
        self.assertEqual(s['state'], 'paused'); self.assertEqual(s['report']['covered_parts'], [1])
        with self.request(f"/api/mock/{s['id']}") as response: self.assertEqual(json.load(response)['state'], 'paused')
        with self.request(f"/api/mock/{s['id']}/resume", {'revision': s['revision']}) as response: s = json.load(response)
        self.assertEqual(s['state'], 'listening'); self.assertEqual(s['draft_duration'], 1)
        with self.request(f"/api/mock/{s['id']}/discard", {}) as response: self.assertTrue(json.load(response)['discarded'])
        with self.assertRaises(HTTPError) as e: self.request(f"/api/mock/{s['id']}")
        self.assertEqual(e.exception.code, 404)

    def test_private_files_and_cross_origin_blocked(self):
        for path in ('/.env', '/agent.py', '/../口语评分标准.md'):
            if not path.isascii(): continue
            with self.assertRaises(HTTPError) as e: self.request(path)
            self.assertEqual(e.exception.code, 404)
        with self.assertRaises(HTTPError) as e: self.request('/api/sessions', {'part': 1}, {'Origin': 'https://unrelated.example'})
        self.assertEqual(e.exception.code, 403)

    def test_local_voice_inventory_and_audio_api(self):
        class VoiceService:
            def installed_voices(self, refresh=False):
                self.refreshed = refresh
                return [{'id': 'zira', 'name': 'Microsoft Zira Desktop', 'lang': 'en-US', 'gender': 'female'}]
            def synthesize(self, voice_id, text):
                self.last = (voice_id, text)
                return {'audio': wav(), 'mime_type': 'audio/wav'}
        voice_service = VoiceService()
        with patch.object(Handler, 'native_speech', voice_service):
            with self.request('/api/voices') as response:
                self.assertEqual(json.load(response)['voices'][0]['gender'], 'female')
            self.assertTrue(voice_service.refreshed)
            with self.request('/api/speech', {'voice_id': 'zira', 'text': 'A question?'}) as response:
                self.assertEqual(json.load(response)['mime_type'], 'audio/wav')
            self.assertEqual(voice_service.last, ('zira', 'A question?'))
        with self.assertRaises(HTTPError) as e: self.request('/api/sessions', {'part': 1}, {'X-Practice-Client': ''})
        self.assertEqual(e.exception.code, 403)


if __name__ == '__main__': unittest.main()
