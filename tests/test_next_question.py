import copy
import random
import unittest
from unittest.mock import patch

from agent import PracticeEngine, PracticeError
from test_agent import FakeAssessor, wav


class NextQuestionTests(unittest.TestCase):
    def setUp(self):
        self.provider = FakeAssessor()
        self.engine = PracticeEngine(self.provider, random.Random(7))
        self.counter = 0

    def next(self, session, **extra):
        self.counter += 1
        return self.engine.next_question(session['id'], {
            'question_id': session['question']['id'], 'request_id': str(self.counter), **extra,
        })

    def test_part1_skips_without_recording_and_never_repeats_current_text(self):
        topics = copy.deepcopy(self.engine.bank['part1'][:2])
        base = topics[0]['questions'][0]
        topics[0]['questions'] = [{**base, 'id':'same-1', 'text':'Do you read?'}, {**base, 'id':'other', 'text':'Do you swim?'}]
        topics[1]['questions'] = [{**base, 'id':'same-2', 'text':'  DO you read?  '}]
        self.engine.bank['part1'] = topics
        s = self.engine.create(1, topic_id=topics[0]['id'])
        for _ in range(10):
            old = s
            self.engine.seen[1] = ['same-1','same-2','other']
            s = self.next(s)
            self.assertNotEqual(self.engine.question_key(s['question']['text']), self.engine.question_key(old['question']['text']))
            self.assertEqual(s['id'], old['id'])
            self.assertEqual(s['answers'], [])
            self.assertFalse(s['topic_practice'])
            self.assertEqual(s['selection'], 'random')
        self.assertFalse(self.provider.calls)

    def test_part2_shuffles_different_cards_even_when_the_pool_resets(self):
        topics = copy.deepcopy(self.engine.bank['part2'][:3])
        topics[1]['prompt'] = topics[0]['prompt']
        self.engine.bank['part2'] = topics
        s = self.engine.create(2, topic_id=topics[0]['id'])
        for _ in range(10):
            old = s
            self.engine.seen[2] = [t['id'] for t in topics]
            s = self.next(s)
            self.assertNotEqual(s['topic']['id'], old['topic']['id'])
            self.assertNotEqual(s['question']['text'], old['question']['text'])
            self.assertEqual(s['state'], 'awaiting_answer')
            self.assertEqual(s['answers'], [])
            source = next(t for t in topics if t['id']==s['topic']['id'])
            self.assertEqual(s['question']['cue_points'], source['cue_points'])
        self.assertFalse(self.provider.calls)

    def test_part3_follows_every_question_then_starts_another_topic_at_first(self):
        topics = copy.deepcopy(self.engine.bank['part2'][:3])
        topics[0]['part3'] = topics[0]['part3'][:2]
        topics[1]['part3'] = topics[1]['part3'][:3]
        topics[2]['part3'] = []
        self.engine.bank['part2'] = topics
        s = self.engine.create(3, topic_id=topics[0]['id'])
        with patch.object(self.provider, 'transcribe', side_effect=AssertionError('Next must not invoke a model')):
            for _ in range(15):
                old = s
                source = next(t for t in topics if t['id']==old['topic']['id'])
                index = old['progress']['current']
                s = self.next(s)
                if index < len(source['part3']):
                    self.assertEqual(s['topic']['id'], old['topic']['id'])
                    self.assertEqual(s['question']['id'], source['part3'][index]['id'])
                    self.assertEqual(s['progress']['current'], index+1)
                else:
                    self.assertNotEqual(s['topic']['id'], old['topic']['id'])
                    new_source = next(t for t in topics if t['id']==s['topic']['id'])
                    self.assertEqual(s['question']['id'], new_source['part3'][0]['id'])
                    self.assertEqual(s['progress']['current'], 1)
                self.assertEqual(s['state'], 'awaiting_answer')
                self.assertIsNone(s['report'])
        self.assertFalse(self.provider.calls)

    def test_next_saves_only_existing_audio_and_end_scores_all_retained_answers(self):
        for part in [1,2,3]:
            with self.subTest(part=part):
                s = self.engine.create(part)
                first = copy.deepcopy(s)
                with patch.object(self.provider, 'transcribe', side_effect=AssertionError('Next must not transcribe')):
                    s = self.next(s, audio=wav())
                    s = self.next(s)
                self.assertEqual(len(s['answers']), 1)
                self.assertEqual(s['answers'][0]['question']['id'], first['question']['id'])
                self.assertEqual(s['answers'][0]['question']['topic_id'], first['topic']['id'])
                self.assertEqual(s['answers'][0]['duration'], 1)
                self.assertIsNone(s['report'])
                count = len(self.provider.calls)
                ended = self.engine.end(s['id'])
                self.assertEqual(len(self.provider.calls), count+1)
                self.assertEqual(len(ended['answers']), 1)

    def test_retry_after_lost_response_does_not_save_or_advance_twice(self):
        s = self.engine.create(3)
        payload = {'request_id':'same-operation','question_id':s['question']['id'],'audio':wav()}
        first = self.engine.next_question(s['id'], payload)
        retry = self.engine.next_question(s['id'], payload)
        self.assertEqual(first, retry)
        self.assertEqual(len(self.engine.get(s['id'])['answers']), 1)
        self.assertEqual(len(first['answers']), 1)
        self.assertFalse(self.provider.calls)

    def test_next_after_grading_starts_a_new_round_and_preserves_original_report(self):
        for part in [1,2,3]:
            with self.subTest(part=part):
                s = self.engine.create(part)
                ended = self.engine.answer(s['id'], {'question_id':s['question']['id'],'audio':wav(),'end_session':True})
                original = copy.deepcopy(ended)
                count = len(self.provider.calls)
                payload = {'question_id':s['question']['id'],'request_id':'after-grade'}
                s = self.engine.next_question(ended['id'], payload)
                self.assertNotEqual(s['id'], ended['id'])
                self.assertNotEqual(s['question']['id'], ended['question']['id'])
                self.assertEqual(s['answers'], [])
                self.assertEqual(s['state'], 'awaiting_answer')
                self.assertEqual(self.engine.public(self.engine.get(ended['id'])), original)
                self.assertEqual(self.engine.next_question(ended['id'], payload), s)
                self.assertEqual(len(self.provider.calls), count)

    def test_stale_question_or_invalid_audio_does_not_change_state(self):
        s = self.engine.create(2)
        for payload in [
            {'request_id':'stale','question_id':'old-question'},
            {'request_id':'bad-audio','question_id':s['question']['id'],'audio':'invalid'},
            {'question_id':s['question']['id']},
        ]:
            with self.assertRaises(PracticeError): self.engine.next_question(s['id'], payload)
            self.assertEqual(self.engine.public(self.engine.get(s['id'])), s)
            self.assertFalse(self.engine.get(s['id'])['busy'])

    def test_no_other_part3_topic_is_a_clear_error_without_losing_answer(self):
        topic = copy.deepcopy(self.engine.bank['part2'][0])
        topic['part3'] = topic['part3'][:1]
        self.engine.bank['part2'] = [topic]
        s = self.engine.create(3)
        with self.assertRaisesRegex(PracticeError, '其他可用话题'):
            self.next(s, audio=wav())
        self.assertEqual(self.engine.public(self.engine.get(s['id'])), s)
        self.assertFalse(self.provider.calls)


if __name__ == '__main__':
    unittest.main()
