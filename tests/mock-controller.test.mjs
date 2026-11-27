import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { encodeWav, toBase64, ExaminerVoice } from '../web/audio.mjs';
import { ExamAudio, ExamCountdown } from '../web/mock-audio.mjs';

// A simulated microphone and speech engine exercise the actual UI controller.
// No browser APIs or real user audio are accessed by this harness.
let now = 0, opens = 0, stops = 0;
const nodes = [], spoken = [], requests = [], elements = new Map();
function element() { return { hidden: false, disabled: false, checked: true, style: {}, classList: { toggle() {}, remove() {} }, setAttribute() {}, append() {}, prepend() {}, remove() {}, querySelector() { return element(); } }; }
const document = { getElementById: id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); }, createElement: element, createTextNode: t => t, querySelectorAll: () => [], addEventListener() {} };
class Context {
  constructor() { this.sampleRate = 24000; this.state = 'running'; this.audioWorklet = { addModule: async () => {} }; }
  async resume() {}
  async close() { this.state = 'closed'; }
  createMediaStreamSource() { return { connect() {} }; }
  createGain() { return { gain: {}, connect() {} }; }
}
class Worklet {
  constructor() { this.port = { postMessage: value => { if (value === 'stop') queueMicrotask(() => this.port.onmessage({ data: { type: 'done', reason: 'manual' } })); } }; nodes.push(this); }
  connect() {} disconnect() {}
}
const spokenVoices = [];
const speechSynthesis = { getVoices: () => ['en-GB', 'en-US', 'en-IN'].map(lang => ({ lang, name: lang, voiceURI: lang })), cancel() {}, speak(u) { spoken.push(u.text); spokenVoices.push(u.voice.lang); queueMicrotask(() => u.onend()); } };
const examiner = new ExaminerVoice({ synthesis: speechSynthesis, Utterance: function(text) { this.text = text; }, storage: {} });
examiner.select('en-GB');
const sandbox = vm.createContext({
  document, window: { speechSynthesis, SpeechSynthesisUtterance: function(text) { this.text = text; }, addEventListener() {} },
  SpeechSynthesisUtterance: function(text) { this.text = text; }, AudioContext: Context, AudioWorkletNode: Worklet,
  navigator: { mediaDevices: { async getUserMedia() { opens++; const track = { stop() { stops++; }, addEventListener() {} }; return { getTracks: () => [track], getAudioTracks: () => [track] }; } } },
  performance: { now: () => now }, ExamAudio, ExamCountdown: class extends ExamCountdown { constructor() { super(() => now); } },
  encodeWav, toBase64, Blob, URL, console, setInterval: () => 1, setTimeout: () => 2, clearTimeout() {},
});
vm.runInContext(fs.readFileSync(new URL('../web/mock-exam.js', import.meta.url), 'utf8').replace(/^import .*;\s*$/gm, '').replace('export class MockExam', 'class MockExam'), sandbox);
const MockExam = vm.runInContext('MockExam', sandbox);
const card = { id: 'card', part: 2, text: 'NEVER SPEAK THE TASK CARD', cue_points: ['Cue point'], topic: 'Topic' };
function state(phase, status, revision, extra = {}) {
  const q = phase === 'closing' ? null : phase.startsWith('part2') ? card : { id: phase, part: phase === 'part1' ? 1 : phase === 'part3' ? 3 : null, text: `Question ${phase}` };
  return { id: 'exam', mode: 'mock', phase, state: status, revision, question: q, prompt: phase.startsWith('part2') ? 'Transition and timing instructions only.' : `Examiner ${phase}`, remaining_seconds: null, draft_duration: 0, progress: { current: 1, part1_total: 3, part3_total: 3, answered: 0, total: 7 }, topic: { title: 'Topic' }, report: null, ...extra };
}
const blankReport = { criteria: {}, overall: {}, limitations: [], covered_parts: [1, 2] };
const script = [
  ['create', state('name', 'prompt', 0)], ['ready', state('name', 'listening', 1)],
  ['answer', state('part1', 'prompt', 2)], ['ready', state('part1', 'listening', 3)],
  ['answer', state('part2_prep', 'prompt', 4)], ['ready', state('part2_prep', 'preparing', 5, { remaining_seconds: 60 })],
  ['tick', state('part2', 'prompt', 6)], ['ready', state('part2', 'listening', 7, { remaining_seconds: 120 })],
  ['pause', state('part2', 'paused', 8, { remaining_seconds: 100, draft_duration: 20, report: blankReport })],
  ['resume', state('part2', 'listening', 9, { remaining_seconds: 100, draft_duration: 20 })],
  ['answer', state('part3', 'prompt', 10)], ['ready', state('part3', 'listening', 11)],
  ['answer', state('closing', 'prompt', 12)], ['ready', state('closing', 'complete', 13, { report: blankReport })],
];
const history = [];
const savedRecordings = [];
const exam = new MockExam({
  voice: examiner,
  recording: async (id, blob) => { savedRecordings.push({ id, blob }); },
  config: () => ({ scoring_enabled: false }), activity() {}, report() {}, history: s => history.push(s.state), settings() {},
  async api(path, body) {
    const action = path === '/api/mock' ? 'create' : path.split('/').at(-1);
    const next = script.shift(); assert.equal(action, next[0]); requests.push({ action, body }); return next[1];
  },
});
const emit = seconds => nodes.at(-1).port.onmessage({ data: { type: 'data', data: new Float32Array(24000 * seconds).fill(.2) } });
assert.equal(elements.get('start-mock').hidden,false);assert.equal(elements.get('mock-resume').hidden,true);assert.equal(elements.get('mock-restart').hidden,true);
assert.ok(Object.values(exam.stageProgress()).every(value=>value===0));
await exam.start(); assert.equal(exam.session.phase, 'name'); assert.equal(opens, 1); assert.equal(stops, 0);
emit(1); await exam.finishAnswer();
assert.equal(exam.session.phase, 'part1'); assert.equal(opens, 1); assert.equal(stops, 0);
exam.session.progress.current=2;assert.equal(exam.stageProgress().part1,1/3);exam.session.progress.current=1;
emit(1); await exam.finishAnswer();
assert.equal(exam.session.state, 'preparing'); assert.equal(opens, 1); assert.equal(stops, 0);
assert.equal(exam.stageProgress().part1,1);assert.equal(exam.stageProgress().part2,0);
exam.countdown.set(30);assert.equal(exam.stageProgress().part2,1/6);exam.countdown.set(60);
emit(60); now += 60000; await exam.finishPreparation();
assert.equal(exam.session.phase, 'part2'); assert.equal(opens, 1); assert.equal(stops, 0);
emit(20); now += 20000; await exam.pause();
assert.equal(stops, 1); assert.equal(exam.session.state, 'paused');
assert.equal(exam.stageProgress().part2,80/180);
const pauseAudio = Buffer.from(requests.find(r => r.action === 'pause').body.audio, 'base64');
assert.equal(pauseAudio.readUInt32LE(40), 24000 * 20 * 2);
now += 500000; assert.equal(exam.countdown.remaining, 100);
assert.equal(exam.stageProgress().part2,80/180,'The stage fill remains frozen throughout a pause');
await exam.resume(); assert.equal(opens, 2); assert.equal(stops, 1);
emit(110); now += 100000; await exam.finishAnswer();
assert.equal(exam.session.phase, 'part3');
const part2Audio = Buffer.from(requests.filter(r => r.action === 'answer')[2].body.audio, 'base64');
assert.equal(part2Audio.readUInt32LE(40), 24000 * 100 * 2, 'resumed answer must use only the remaining 100 seconds');
assert.equal(stops, 1, 'Part 3 must keep the continuous stream open');
emit(1); await exam.finishAnswer();
assert.equal(exam.session.state, 'complete'); assert.equal(stops, 2); assert.equal(script.length, 0);
assert.ok(Object.values(exam.stageProgress()).every(value=>value===1));
assert.equal(spoken.some(t => t.includes(card.text)), false);
assert.deepEqual(history, ['paused', 'complete']);
assert.equal(savedRecordings.length, 2, 'both paused and completed exams persist continuous audio');
assert.equal(savedRecordings[1].blob.size, 44 + 24000 * 193 * 2);
assert.ok(spokenVoices.length >= 6); assert.ok(spokenVoices.every(lang => lang === 'en-GB'), 'selected accent applies to the greeting, questions, transitions and closing');
assert.equal(exam.audio.samples, 24000 * 193, 'archive retains prep and active phases, excludes paused wall time');
for (let i = 0; i < 2; i++) {
  script.push(['discard', { discarded: true }], ['create', state('name', 'prompt', 0)], ['ready', state('name', 'listening', 1)]);
  await exam.start(true);
  assert.equal(exam.session.phase, 'name'); assert.equal(exam.audio.samples, 0);
  assert.equal(opens, 3 + i); assert.equal(stops, 2 + i);
  emit(1);
}
script.push(['pause', state('name', 'paused', 2, { report: { ...blankReport, covered_parts: [] } })]);
await exam.pause(); assert.equal(stops, 4); assert.equal(script.length, 0);
const beforeMissing = { opens, requests: requests.length, session: exam.session };
speechSynthesis.getVoices = () => [{ lang: 'en-US', name: 'American', voiceURI: 'American' }]; examiner.refresh();
await exam.start(true); await exam.resume();
assert.equal(opens, beforeMissing.opens); assert.equal(requests.length, beforeMissing.requests);
assert.equal(exam.session, beforeMissing.session, 'a missing selected accent cannot discard or resume an exam');
console.log('PASS: actual controller flow, continuous microphone, partial pause scoring, resumed 120s cap, no card reading, final feedback, restart during and after an exam.');
