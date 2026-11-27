import copy
import json
import random
import unittest
from agent import PracticeError, ROOT
from mock_exam import MockExamEngine
from test_agent import FakeAssessor, wav


class Clock:
    value = 1000
    def __call__(self):
        return self.value
    def add(self, seconds):
        self.value += seconds


class MockTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.provider = FakeAssessor()
        self.bank = json.loads((ROOT / 'data/question-bank.json').read_text(encoding='utf-8'))
        self.engine = MockExamEngine(self.bank, self.provider, random.Random(7), self.clock)
        self.s = self.engine.create()

    def action(self, method, **extra):
        self.s = getattr(self.engine, method)(self.s['id'], {'revision': self.s['revision'], **extra})
        return self.s

    def answer(self, seconds=1):
        return self.action('answer', question_id=self.s['question']['id'], audio=wav(seconds))

    def to_preparation(self):
        self.action('ready'); self.answer()
        while self.s['phase'] == 'part1':
            self.action('ready'); self.answer()
        self.action('ready')
        self.assertEqual(self.s['state'], 'preparing')

    def to_part2(self):
        self.to_preparation(); self.clock.add(60); self.action('tick'); self.action('ready')

    def test_plan_two_topics_one_followup_or_three_topics_no_followup(self):
        observed = set()
        for seed in range(40):
            engine = MockExamEngine(self.bank, self.provider, random.Random(seed))
            s = engine.get(engine.create()['id'])
            count = s['topic_count']; observed.add(count)
            self.assertEqual(len(s['part1']), 3)
            self.assertEqual(sum(bool(q.get('followup')) for q in s['part1']), int(count == 2))
            self.assertEqual(len({q['topic'] for q in s['part1']}), count)
            self.assertEqual(len({q['id'] for q in s['part1']}), 3)
        self.assertEqual(observed, {2, 3})

    def test_part3_draws_three_or_four_from_same_topic(self):
        counts = set()
        for seed in range(40):
            engine = MockExamEngine(self.bank, self.provider, random.Random(seed))
            s = engine.get(engine.create()['id'])
            topic = next(t for t in self.bank['part2'] if t['id'] == s['topic']['id'])
            counts.add(len(s['part3']))
            self.assertIn(len(s['part3']), (3, 4))
            self.assertTrue({q['id'] for q in s['part3']} <= {q['id'] for q in topic['part3']})
            self.assertTrue(all(q['topic'] == topic['title'] for q in s['part3']))
        self.assertEqual(counts, {3, 4})

    def test_card_not_read_in_mock_prompts(self):
        self.to_preparation()
        self.assertNotIn(self.s['question']['text'], self.s['prompt'])
        self.clock.add(60); self.action('tick')
        self.assertNotIn(self.s['question']['text'], self.s['prompt'])
        self.assertIn('begin', self.s['prompt'])

    def test_full_exam_grades_once_after_last_answer_and_excludes_name(self):
        self.to_part2()
        self.assertFalse(self.provider.calls)
        self.clock.add(120); self.answer(120)
        while self.s['phase'] == 'part3':
            self.action('ready'); self.answer()
        self.assertFalse(self.provider.calls)
        self.assertEqual(self.s['phase'], 'closing')
        self.action('ready')
        self.assertEqual(self.s['state'], 'complete')
        self.assertEqual(len(self.provider.calls), 1)
        answers, part, scope, followup = self.provider.calls[0]
        self.assertEqual(scope, 'full_mock'); self.assertIsNone(part)
        self.assertEqual({a['part'] for a in answers}, {1, 2, 3})
        self.assertTrue(all(a['question']['id'] != 'name' for a in answers))
        self.assertEqual(self.s['report']['covered_parts'], [1, 2, 3])
        self.assertEqual(self.s['report']['overall']['label'], '模拟口语参考分')

    def test_server_enforces_preparation_and_part2_deadlines(self):
        self.to_preparation()
        with self.assertRaises(PracticeError): self.action('tick')
        self.clock.add(59.999)
        with self.assertRaises(PracticeError): self.action('tick')
        self.clock.add(.001); self.action('tick'); self.action('ready')
        with self.assertRaises(PracticeError): self.answer(120)
        self.clock.add(119.99)
        with self.assertRaises(PracticeError): self.answer(120)
        self.clock.add(.01); self.answer(121)
        self.assertEqual(self.s['answers'][-1]['duration'], 120)

    def test_pausing_in_preparation_freezes_remaining_time(self):
        self.to_preparation(); self.clock.add(17)
        self.action('pause'); self.assertEqual(self.s['remaining_seconds'], 43)
        self.clock.add(1000)
        self.s = self.engine.public(self.engine.get(self.s['id']))
        self.assertEqual(self.s['remaining_seconds'], 43)
        self.action('resume'); self.assertEqual(self.s['remaining_seconds'], 43)
        self.clock.add(42)
        with self.assertRaises(PracticeError): self.action('tick')
        self.clock.add(1); self.action('tick')
        self.assertEqual(self.s['phase'], 'part2')

    def test_pause_includes_current_partial_answer_and_resume_joins_without_duplicates(self):
        self.to_part2(); self.clock.add(20)
        self.action('pause', question_id=self.s['question']['id'], audio=wav(20))
        self.assertEqual(self.s['remaining_seconds'], 100)
        self.assertEqual(self.s['draft_duration'], 20)
        graded = self.provider.calls[-1][0]
        self.assertTrue(graded[-1]['partial']); self.assertEqual(graded[-1]['duration'], 20)
        self.assertEqual(self.s['report']['covered_parts'], [1, 2])
        self.assertNotEqual(self.s['report']['sample_scope'], 'full_mock')
        self.clock.add(500); self.action('resume')
        self.assertEqual(self.s['remaining_seconds'], 100)
        self.clock.add(100); self.answer(110)
        self.assertEqual(len([a for a in self.s['answers'] if a['part'] == 2]), 1)
        self.assertEqual(self.s['answers'][-1]['id'], graded[-1]['id'])
        self.assertEqual(self.s['answers'][-1]['duration'], 120)
        self.assertEqual(self.s['draft_duration'], 0)

    def test_multiple_pauses_accumulate_one_answer(self):
        self.action('ready'); self.answer(); self.action('ready')
        for _ in range(2):
            self.action('pause', question_id=self.s['question']['id'], audio=wav(2))
            self.action('resume')
        self.answer(1)
        self.assertEqual(len(self.s['answers']), 1)
        self.assertEqual(self.s['answers'][0]['duration'], 5)

    def test_short_fragment_is_preserved_at_pause(self):
        self.action('ready'); self.answer(); self.action('ready')
        self.action('pause', question_id=self.s['question']['id'], audio=wav(.1))
        self.assertEqual(self.s['draft_duration'], .1)
        self.assertEqual(self.provider.calls[-1][0][-1]['duration'], .1)
        self.action('resume'); self.answer(.9)
        self.assertEqual(self.s['answers'][0]['duration'], 1)

    def test_name_and_greeting_pause_do_not_produce_ability_samples(self):
        self.action('pause')
        self.assertEqual(self.s['report']['covered_parts'], [])
        self.action('resume'); self.action('ready')
        self.action('pause', question_id='name', audio=wav())
        self.assertEqual(self.provider.calls[-1][0], [])
        self.assertEqual(self.s['report']['covered_parts'], [])

    def test_stale_or_duplicate_answer_rejected(self):
        self.action('ready')
        old = copy.deepcopy(self.s); self.answer()
        with self.assertRaises(PracticeError) as caught:
            self.engine.answer(self.s['id'], {'revision': old['revision'], 'question_id': 'name', 'audio': wav()})
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(self.s['progress']['answered'], 0)

    def test_failed_grading_retains_audio_and_retry_recovers(self):
        self.action('ready'); self.answer(); self.action('ready')
        self.provider.failure = True
        self.action('pause', question_id=self.s['question']['id'], audio=wav())
        self.assertEqual(self.s['report']['status'], 'input_error')
        self.assertTrue(self.engine.get(self.s['id'])['draft']['audio'])
        self.provider.failure = False
        self.s = self.engine.retry(self.s['id'])
        self.assertEqual(self.s['report']['status'], 'assessed')
        self.assertEqual(self.s['state'], 'paused')

    def test_invalid_audio_does_not_advance_or_drop_draft(self):
        self.action('ready')
        old = self.s['revision']
        with self.assertRaises(PracticeError): self.action('answer', question_id='name', audio='broken')
        self.assertEqual(self.engine.get(self.s['id'])['revision'], old)
        self.assertIsNone(self.engine.get(self.s['id'])['draft'])

    def test_discard_allows_fresh_independent_plan(self):
        sid = self.s['id']; self.engine.discard(sid)
        with self.assertRaises(PracticeError): self.engine.get(sid)
        new = self.engine.create()
        self.assertNotEqual(new['id'], sid)
        self.assertEqual(new['phase'], 'name'); self.assertEqual(new['progress']['answered'], 0)

    def test_public_state_never_contains_raw_audio_or_future_questions(self):
        self.action('ready'); self.answer()
        public = json.dumps(self.s)
        self.assertNotIn('"audio":', public)
        self.assertNotIn('"part3": [', public)
        self.assertNotIn('"part1": [', public)


if __name__ == '__main__':
    unittest.main()
