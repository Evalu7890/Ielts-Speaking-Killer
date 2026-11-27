"""Guided mock exam, server-owned deadlines and resumable answer audio."""
import base64
import copy
import io
import random
import threading
import time
import uuid
import wave
from contextlib import contextmanager

from agent import PracticeError, decode_wav, empty_report


def join_audio(first, second, limit):
    """Combine an interrupted answer without adding the pause to the sample."""
    if not first:
        return decode_wav(second, limit, min_seconds=0.01)[:2]
    with wave.open(io.BytesIO(base64.b64decode(first)), 'rb') as a, wave.open(io.BytesIO(base64.b64decode(second)), 'rb') as b:
        if (a.getnchannels(), a.getsampwidth(), a.getframerate()) != (b.getnchannels(), b.getsampwidth(), b.getframerate()):
            raise PracticeError('继续录音的采样格式发生变化，请重新开始实战。')
        params = a.getparams()
        frames = (a.readframes(a.getnframes()) + b.readframes(b.getnframes()))[:int(limit * a.getframerate()) * a.getnchannels() * 2]
    output = io.BytesIO()
    with wave.open(output, 'wb') as out:
        out.setparams(params)
        out.writeframes(frames)
    return base64.b64encode(output.getvalue()).decode('ascii'), len(frames) / (params.framerate * params.nchannels * 2)


class MockExamEngine:
    def __init__(self, bank, assessor, rng=None, clock=None):
        self.bank, self.assessor = bank, assessor
        self.rng = rng or random.SystemRandom()
        self.clock = clock or time.monotonic
        self.sessions = {}
        self.lock = threading.RLock()

    def create(self):
        topics = self.rng.sample(self.bank['part1'], self.rng.choice((2, 3)))
        part1 = []
        follow_index = self.rng.randrange(2) if len(topics) == 2 else -1
        for i, topic in enumerate(topics):
            question = copy.deepcopy(self.rng.choice(topic['questions']))
            question.update(part=1, topic=topic['title'])
            part1.append(question)
            if i == follow_index:
                # A fresh, equally simple Part 1 question about the same topic.
                # Retain the bank question as context; do not pretend it is a PDF question.
                part1.append({'id': uuid.uuid4().hex, 'part': 1, 'topic': topic['title'], 'text': 'Can you tell me a little more about your own experience with that?', 'followup': True, 'source_page': None})
        eligible = [t for t in self.bank['part2'] if len(t['part3']) >= 3]
        topic = copy.deepcopy(self.rng.choice(eligible))
        count = self.rng.choice((3, 4)) if len(topic['part3']) >= 4 else 3
        part3 = self.rng.sample(topic['part3'], count)
        for q in part3:
            q.update(part=3, topic=topic['title'])
        card = {'id': topic['id'] + '-card', 'part': 2, 'topic': topic['title'], 'text': topic['prompt'], 'cue_points': topic['cue_points'], 'source_page': topic['source_page']}
        sid = uuid.uuid4().hex
        s = {'id': sid, 'mode': 'mock', 'topic': {k: topic.get(k) for k in ('id', 'title', 'status', 'source_page')}, 'part1': part1, 'part3': part3, 'card': card, 'topic_count': len(topics), 'phase': 'name', 'state': 'prompt', 'index': 0, 'answers': [], 'draft': None, 'name_answer': None, 'report': None, 'deadline': None, 'remaining': None, 'busy': False, 'updated': self.clock(), 'revision': 0}
        with self.lock:
            for old in list(self.sessions):
                if self.clock() - self.sessions[old]['updated'] > 21600 and not self.sessions[old]['busy']:
                    del self.sessions[old]
            if len(self.sessions) >= 10:
                old = next((key for key, value in self.sessions.items() if value['state'] in ('complete', 'paused') and not value['busy']), None)
                if old:
                    del self.sessions[old]
                else:
                    raise PracticeError('进行中的实战过多，请先结束一轮。')
            self.sessions[sid] = s
        return self.public(s)

    def get(self, sid):
        if sid not in self.sessions:
            raise PracticeError('实战会话已过期，请重新开始。', 404)
        return self.sessions[sid]

    @contextmanager
    def operation(self, sid):
        with self.lock:
            s = self.get(sid)
            if s['busy']:
                raise PracticeError('上一项操作仍在处理中，请稍候。', 409)
            s['busy'] = True
        try:
            yield s
        finally:
            with self.lock:
                s['busy'] = False
                s['updated'] = self.clock()

    def question(self, s):
        if s['phase'] == 'name':
            return {'id': 'name', 'text': 'May I have your full name, please?', 'part': None}
        if s['phase'] in ('part2_prep', 'part2'):
            return s['card']
        if s['phase'] in ('part1', 'part3'):
            return s[s['phase']][s['index']]
        return None

    def prompt(self, s):
        q = self.question(s)
        if s['phase'] == 'name':
            return 'Hello. Welcome to your IELTS speaking mock test. I will be your examiner today. May I have your full name, please?'
        if s['phase'] == 'part1':
            return ('Thank you. Let us begin Part 1. I will ask you some questions about yourself. ' if s['index'] == 0 else '') + q['text']
        if s['phase'] == 'part2_prep':
            return 'Now we will move on to Part 2. Here is your task card. You have one minute to prepare, and then two minutes to speak. You may make notes. Your preparation time starts now.'
        if s['phase'] == 'part2':
            return 'Your preparation time is over. Please begin your Part 2 answer now.'
        if s['phase'] == 'part3':
            return ('Thank you. Time is up. Part 2 is now finished. We will move on to Part 3 and discuss the same topic in more detail. ' if s['index'] == 0 else '') + q['text']
        return 'Thank you. That is the end of the speaking mock test.'

    def remaining(self, s):
        return max(0, s['deadline'] - self.clock()) if s['deadline'] is not None else s['remaining']

    def public(self, s):
        with self.lock:
            return copy.deepcopy({'id': s['id'], 'mode': 'mock', 'phase': s['phase'], 'state': s['state'], 'revision': s['revision'], 'question': self.question(s), 'prompt': self.prompt(s), 'topic': s['topic'], 'remaining_seconds': self.remaining(s), 'part1_topic_count': s['topic_count'], 'progress': {'part1_total': len(s['part1']), 'part3_total': len(s['part3']), 'current': s['index'] + 1, 'answered': len(s['answers']), 'total': len(s['part1']) + 1 + len(s['part3'])}, 'answers': [{k: a.get(k) for k in ('id', 'part', 'question', 'duration', 'transcript')} for a in s['answers']], 'draft_duration': (s['draft'] or {}).get('duration', 0), 'report': s['report']})

    def check(self, s, payload):
        if payload.get('revision') != s['revision']:
            raise PracticeError('实战阶段已更新，请同步后继续。', 409)

    def ready(self, sid, payload):
        with self.operation(sid) as s:
            self.check(s, payload)
            if s['state'] != 'prompt':
                raise PracticeError('当前阶段不能开始回答。', 409)
            if s['phase'] == 'closing':
                s['state'] = 'complete'
                self.grade(s, True)
            else:
                s['state'] = 'preparing' if s['phase'] == 'part2_prep' else 'listening'
                if s['phase'] in ('part2_prep', 'part2'):
                    s['deadline'] = self.clock() + (60 if s['phase'] == 'part2_prep' else 120)
                s['revision'] += 1
            return self.public(s)

    def tick(self, sid, payload):
        with self.operation(sid) as s:
            self.check(s, payload)
            if s['state'] != 'preparing' or self.remaining(s) > 0:
                raise PracticeError('一分钟准备时间尚未结束。', 409)
            s.update(phase='part2', state='prompt', deadline=None, remaining=None)
            s['revision'] += 1
            return self.public(s)

    def accept_audio(self, s, payload):
        q = self.question(s)
        if payload.get('question_id') != q['id']:
            raise PracticeError('回答与当前题目不匹配。', 409)
        if not payload.get('audio'):
            return s['draft']
        limit = 120 if s['phase'] == 'part2' else 600
        audio, duration, _ = decode_wav(payload['audio'], limit, min_seconds=0.01)
        draft = s['draft']
        if draft:
            audio, duration = join_audio(draft['audio'], audio, limit)
        if sum(a['duration'] for a in s['answers']) + duration > 1800:
            raise PracticeError('本轮回答已达到 30 分钟的录音资源上限。')
        answer = {'id': draft['id'] if draft else uuid.uuid4().hex, 'part': q['part'], 'question': copy.deepcopy(q), 'audio': audio, 'duration': duration, 'transcript': '', 'transcript_kind': 'none', 'partial': True}
        s['draft'] = answer
        return answer

    def answer(self, sid, payload):
        with self.operation(sid) as s:
            self.check(s, payload)
            if s['state'] != 'listening':
                raise PracticeError('当前阶段未在等待回答。', 409)
            if s['phase'] == 'part2' and self.remaining(s) > 0:
                raise PracticeError('Part 2 的两分钟答题时间尚未结束。', 409)
            answer = self.accept_audio(s, payload)
            if not answer:
                raise PracticeError('尚未收到有效录音，请暂停检查麦克风。')
            answer['partial'] = False
            if s['phase'] == 'name':
                s['name_answer'] = answer
                s.update(phase='part1', index=0)
            else:
                s['answers'].append(answer)
                if s['phase'] == 'part1':
                    if s['index'] + 1 < len(s['part1']):
                        s['index'] += 1
                    else:
                        s.update(phase='part2_prep', index=0)
                elif s['phase'] == 'part2':
                    s.update(phase='part3', index=0)
                elif s['index'] + 1 < len(s['part3']):
                    s['index'] += 1
                else:
                    s.update(phase='closing', index=0)
            s.update(state='prompt', draft=None, deadline=None, remaining=None, report=None)
            s['revision'] += 1
            return self.public(s)

    def grade(self, s, complete=False):
        answers = copy.deepcopy(s['answers'])
        if s['draft'] and s['draft']['part']:
            answers.append(copy.deepcopy(s['draft']))
        parts = sorted({a['part'] for a in answers})
        full = complete and parts == [1, 2, 3]
        scope = 'full_mock' if full else 'part_session'
        part = parts[0] if len(parts) == 1 else None
        try:
            report, _ = self.assessor.assess(answers, part, scope)
        except PracticeError as exc:
            report = empty_report(part, scope, str(exc), 'input_error')
            report['input']['audio_available'] = any(a.get('audio') for a in answers)
        report['covered_parts'] = parts
        report['overall']['label'] = '模拟口语参考分' if full else '中途暂停参考分'
        report['limitations'].append('评分只依据考生回答；问候、姓名、考官读题和准备时间不计入能力样本。')
        if not full:
            report['limitations'].append('本轮尚未完成，含暂停前已说出的回答片段；该分数不能代表完整模拟表现。')
        report['session_history'] = [{k: a.get(k) for k in ('id', 'part', 'question', 'duration', 'partial')} for a in answers]
        if not self.assessor.enabled:
            report['next_step'] = '在模型设置中连接音频评分模型，再点击重新评估；录音已保留在本地会话。'
        s['report'] = report

    def pause(self, sid, payload):
        with self.operation(sid) as s:
            self.check(s, payload)
            if s['state'] in ('paused', 'complete'):
                raise PracticeError('本轮已经暂停或结束。', 409)
            previous = s['state']
            if previous == 'listening':
                self.accept_audio(s, payload)
            s['remaining'] = self.remaining(s)
            s['deadline'] = None
            s['resume_state'] = previous
            s['state'] = 'paused'
            s['revision'] += 1
            self.grade(s)
            return self.public(s)

    def resume(self, sid, payload):
        with self.operation(sid) as s:
            self.check(s, payload)
            if s['state'] != 'paused':
                raise PracticeError('当前会话未暂停。', 409)
            s['state'] = s.pop('resume_state')
            if s['remaining'] is not None:
                s['deadline'] = self.clock() + s['remaining']
            s['report'] = None
            s['revision'] += 1
            return self.public(s)

    def retry(self, sid):
        with self.operation(sid) as s:
            if s['state'] not in ('paused', 'complete'):
                raise PracticeError('请先暂停或结束，再评估本轮。', 409)
            self.grade(s, s['state'] == 'complete')
            return self.public(s)

    def discard(self, sid):
        with self.lock:
            s = self.get(sid)
            if s['busy']:
                raise PracticeError('本轮正在处理，请稍候再重新开始。', 409)
            del self.sessions[sid]
        return {'discarded': True}
