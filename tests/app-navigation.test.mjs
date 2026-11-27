import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { ACCENTS, VOICE_PROFILES, ExaminerVoice, LocalSpeechPlayer, RecordingStore, encodeWav, toBase64 } from '../web/audio.mjs';
import { IDBFactory } from 'fake-indexeddb';
import { resolveObjectURL } from 'node:buffer';
import { ExamAudio, ExamCountdown } from '../web/mock-audio.mjs';

// Run the actual application and mock controller against an isolated DOM and
// storage harness. These tests do not touch a browser, microphone or user data.
const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const source = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8').replace(/^import .*;\s*$/gm, '');
const mockSource = fs.readFileSync(new URL('../web/mock-exam.js', import.meta.url), 'utf8').replace(/^import .*;\s*$/gm, '').replace('export class MockExam', 'class MockExam');
assert.ok(html.indexOf('id="practice-heading"') < html.indexOf('id="voice-settings"'));
assert.ok(html.indexOf('id="mock-heading"') < html.indexOf('id="voice-settings"'));
assert.equal((html.match(/data-voice-profile=/g) || []).length, 4);
assert.ok(!html.includes('印度英语'));

const report = label => ({ criteria: { GRA: { band: 6, rationale: label + ' grammar feedback', evidence: [], limitations: [] } }, overall: { label, display_band: null, raw_mean: null }, transcripts: [], priority_feedback: [{ criterion: 'GRA', issue: label + ' improvement', original: 'I enjoys books', suggested_revision: 'I enjoy books', practice: 'Review subject-verb agreement' }], limitations: [], next_step: 'Practise again' });
const record = (id, extra = {}) => ({ id, part: 1, state: 'complete', topic: { title: 'Topic ' + id }, date: '2026-11-10T00:00:00Z', report: report(id), answers: [{ id: 'answer-' + id, part: 1, question: { text: 'Question ' + id }, transcript: 'Answer ' + id }], ...extra });
const session = (state = 'awaiting_answer', extra = {}) => ({ id: 'practice-1', part: 1, state, topic: { title: 'Books', status: '本季题库' }, question: { id: 'q1', text: 'Do you like reading books?' }, progress: { current: 1, total: 1, answered: 0 }, warnings: [], answers: [], report: null, ...extra });
const deferred = () => { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };
const flush = () => new Promise(resolve => setImmediate(resolve));

async function harness(records = [], hash = '', options = {}) {
  const elements = new Map(), staticNodes = [], events = new Map(), requests = [], queued = [];
  const storage = new Map([['speakwell-history', JSON.stringify(records)]]);
  let focused = null;
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase(); this.dataset = {}; this.attributes = {}; this.style = {};
      this.hidden = false; this.disabled = false; this.checked = false; this.value = ''; this.children = []; this.parts = new Map();
      this.className = ''; this.textContent = ''; this._html = ''; this.scrolls = [];
      this.classList = {
        toggle: (name, force) => { const classes = new Set(this.className.split(/\s+/).filter(Boolean)); const add = force ?? !classes.has(name); add ? classes.add(name) : classes.delete(name); this.className = [...classes].join(' '); return add; },
        add: name => this.classList.toggle(name, true), remove: name => this.classList.toggle(name, false), contains: name => this.className.split(/\s+/).includes(name),
      };
    }
    setAttribute(name, value) { this.attributes[name] = String(value); if (name === 'class') this.className = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    set innerHTML(value) {
      this._html = value; this.children = [];
      for (const match of value.matchAll(/<([a-z][\w-]*)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
        const child = new Element(match[1]); child.id = match[2]; elements.set(child.id, child); this.children.push(child);
      }
    }
    get innerHTML() { return this._html; }
    append(...children) { this.children.push(...children); for (const child of children) if (child.id) elements.set(child.id, child); }
    prepend(...children) { this.children.unshift(...children); for (const child of children) if (child.id) elements.set(child.id, child); }
    replaceChildren(...children) { this.children = [...children]; this._html = ''; }
    remove() {}
    pause() { this.paused = true; }
    focus() { focused = this; }
    scrollIntoView(options) { this.scrolls.push(options); }
    close() { this.open = false; }
    showModal() { this.open = true; }
    querySelectorAll(selector) { return selector === '.history-card' ? this.children.filter(child => child.className?.split(/\s+/).includes('history-card')) : []; }
    querySelector(selector) { if (!this.parts.has(selector)) this.parts.set(selector, new Element()); return this.parts.get(selector); }
  }
  for (const match of html.matchAll(/<([a-z][\w-]*)\b([^>]*)>/g)) {
    const node = new Element(match[1]), attributes = match[2];
    for (const attr of attributes.matchAll(/([\w-]+)="([^"]*)"/g)) {
      node.setAttribute(attr[1], attr[2]);
      if (attr[1] === 'id') { node.id = attr[2]; elements.set(node.id, node); }
      if (attr[1].startsWith('data-')) node.dataset[attr[1].slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = attr[2];
      if (attr[1] === 'value') node.value = attr[2];
    }
    node.hidden = /\bhidden\b/.test(attributes); node.disabled = /\bdisabled\b/.test(attributes);
    staticNodes.push(node);
  }
  const $ = id => elements.get(id) || null;
  const location = { hash };
  const window = { location, addEventListener(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); }, scrollTo() {}, history: { pushState(_, __, hash) { location.hash = hash; }, replaceState(_, __, hash) { location.hash = hash; } } };
  const document = { getElementById: $, createElement: tag => new Element(tag), createTextNode: value => value, addEventListener() {}, querySelectorAll(selector) { return selector === '[data-part]' ? staticNodes.filter(n => n.dataset.part) : selector === '[data-voice-profile]' ? staticNodes.filter(n => n.dataset.voiceProfile) : []; } };
  const localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  const spoken = [], worklets = [], tracks = [], contexts = [];
  const synthesis = { getVoices: () => [{lang:'en-GB',name:'Google UK English Male',voiceURI:'gb-m'}, {lang:'en-GB',name:'Google UK English Female',voiceURI:'gb-f'}, {lang:'en-US',name:'Microsoft David',voiceURI:'us-m'}, {lang:'en-US',name:'Microsoft Zira',voiceURI:'us-f'}], cancel() {}, addEventListener() {}, speak(utterance) { spoken.push(utterance); if (!options.holdSpeech) queueMicrotask(() => utterance.onend()); } };
  const mediaDevices = { async getUserMedia() {
    if (options.micPermission) return options.micPermission;
    const track = { stopped: false, stop() { this.stopped = true; }, addEventListener() {} }; tracks.push(track);
    return { active: true, getTracks: () => [track], getAudioTracks: () => [track] };
  } };
  class AudioContext {
    constructor() { this.sampleRate = 24000; this.state = 'running'; this.audioWorklet = { addModule: async () => {} }; contexts.push(this); }
    async resume() {} async close() { this.state = 'closed'; }
    createMediaStreamSource() { return { connect() {} }; } createGain() { return { gain: {}, connect() {} }; }
  }
  class AudioWorkletNode {
    constructor() { this.port = { postMessage: () => { if (!options.droppedStop) queueMicrotask(() => this.port.onmessage?.({ data: { type: 'done', reason: 'manual' } })); } }; worklets.push(this); }
    connect() {} disconnect() {}
  }
  const database = new IDBFactory();
  const context = vm.createContext({
    document, window, localStorage, console, Blob, URL, ACCENTS, VOICE_PROFILES, LocalSpeechPlayer, encodeWav, toBase64, ExamAudio, ExamCountdown,
    ExaminerVoice: class extends ExaminerVoice { constructor(options) { super({ ...options, synthesis, Utterance: function(text) { this.text = text; }, storage: localStorage }); } },
    RecordingStore: class extends RecordingStore { constructor() { super(database); } },
    navigator: { mediaDevices }, AudioContext, AudioWorkletNode, AbortSignal, performance, setInterval: () => 1, clearInterval() {}, setTimeout, clearTimeout,
    async fetch(path, requestOptions) {
      requests.push({ path, body: requestOptions?.body && JSON.parse(requestOptions.body) });
      let data;
      if (path === '/api/config' && !requestOptions?.body) data = { scoring_enabled: false, model: 'test', bank: { part1_topics: 46, part2_topics: 77, part3_questions: 435 }, source: { as_of: '2026-09-25' } };
      else if (path === '/api/voices') data = {voices:[]};
      else if (path === '/api/topics') data = options.bank || {part1:[{id:'p1-books',title:'Books',status:'新题',questions:[{id:'b1',text:'Do you enjoy reading?'}]}],part2:[{id:'p2-books',title:'A favourite book',status:'保留题',prompt:'Describe a book you like.',cue_points:['What it is'],part3:[{id:'b3',text:'Why do people read?'}]}]};
      else { const next = queued.shift(); assert.ok(next, 'An API response is queued for ' + path); assert.equal(path, next.path); data = await next.data; }
      return { ok: true, json: async () => JSON.parse(JSON.stringify(data)) };
    },
  });
  context.MockExam = vm.runInContext(`(() => { ${mockSource}; return MockExam; })()`, context);
  const app = await vm.runInContext(`(async () => { ${source}; return { showView, showHistory, selectHistoryItem, saveHistory, renderSession, refreshControls, startPractice, startRecording, endSession, nextPracticeQuestion, submitAnswer, continuePart3, savePracticeRecording, recordings, examiner, mock, bankReady: () => bankLoad, mediaReady: () => historyMediaPromise, whenSaved: () => practiceRun?.captureTask, draft: () => practiceRun?.draft, settled: () => practiceRun?.ending || practiceRun?.pending, state: () => ({ view, session, history, historySelectionId, busy, recording, preparing }) }; })()`, context);
  return { app, $, elements, staticNodes, storage, location, requests, queued, events, tracks, contexts, worklets, spoken, focus: () => focused, enqueue(path, data) { queued.push({ path, data }); }, emit(seconds = 1) { worklets.at(-1).port.onmessage({ data: { type: 'data', data: new Float32Array(seconds * 24000).fill(.2) } }); } };
}

// History is an independent page; selection never overwrites the live report.
const records = Array.from({ length: 9 }, (_, index) => record(String(index + 1)));
records[1].part2_result = record('linked-part2', { part: 2 });
const h = await harness(records);
assert.equal(h.$('report-section').hidden, false);
assert.equal(h.$('mock-report-section').hidden, false);
assert.ok(h.$('report-section').classList.contains('report-placeholder'));
assert.match(h.$('report-section').innerHTML, /评分反馈/);
assert.match(h.$('report-section').innerHTML, /待评分/);
assert.equal((h.$('report-section').innerHTML.match(/aria-label="未评分"/g) || []).length, 4, 'all four criteria are visible without invented scores');
h.$('report-section').innerHTML = 'CURRENT PRACTICE REPORT';
assert.equal(h.app.showHistory(), true);
assert.equal(h.location.hash, '#history'); assert.equal(h.app.state().view, 'history');
assert.equal(h.$('practice-view').hidden, true); assert.equal(h.$('mock-view').hidden, true); assert.equal(h.$('voice-settings').hidden, true);
assert.equal(h.$('history-heading').hidden, false); assert.equal(h.$('history-nav').getAttribute('aria-current'), 'page');
assert.equal(h.$('history-list').children.length, 9); assert.equal(h.app.state().historySelectionId, '1');
assert.match(h.$('history-answers').innerHTML, /Question 1/); assert.match(h.$('history-answers').innerHTML, /Answer 1/);
assert.match(h.$('history-report-section').innerHTML, /1 grammar feedback/);
assert.equal(h.$('report-section').innerHTML, 'CURRENT PRACTICE REPORT');
h.$('history-list').children[1].onclick();
assert.equal(h.app.state().historySelectionId, '2'); assert.equal(h.location.hash, '#history');
assert.match(h.$('history-report-section').innerHTML, /2 improvement/); assert.equal(h.$('history-part2-report-section').hidden, false);
h.$('history-list').children[2].onclick(); assert.equal(h.$('history-part2-report-section').hidden, true);
h.$('history-list').children[2].onkeydown({ key: 'End', preventDefault() {} });
assert.equal(h.app.state().historySelectionId, '9'); assert.equal(h.focus(), h.$('history-list').children[8]);
h.app.showView('practice'); h.app.showHistory(); assert.equal(h.app.state().historySelectionId, '1');

// Direct history links, empty records, and legacy reports have safe defaults.
const empty = await harness([], '#history');
assert.equal(empty.$('history-empty').hidden, false); assert.equal(empty.$('history-detail').hidden, true); assert.equal(empty.$('clear-history').disabled, true);
empty.$('history-start-practice').onclick(); assert.equal(empty.location.hash, '#practice');
const old = await harness([record('legacy', { answers: undefined, report: { ...report('legacy'), transcripts: [{ text: '<script>old answer</script>' }] } })], '#history');
assert.ok(!old.$('history-answers').innerHTML.includes('未保存题目')); assert.ok(!old.$('history-answers').innerHTML.includes('<script>'));
await h.$('clear-history').onclick(); assert.equal(h.$('history-empty').hidden, false); assert.equal(h.$('history-detail').hidden, true); assert.equal(h.storage.has('speakwell-history'), false);

// Four profiles share the same controls across practice and mock views.
const p = await harness();
const profileButtons = p.staticNodes.filter(n => n.dataset.voiceProfile);
assert.equal(profileButtons.length, 4); assert.ok(profileButtons.every(n => !n.disabled));
profileButtons[3].onclick(); assert.equal(p.app.examiner.profile.id, 'en-US-female');
profileButtons[0].onclick(); assert.equal(p.app.examiner.profile.id, 'en-GB-male');
p.app.renderSession(session('complete', {report:report('completed'), answers:[{id:'a1',question:{text:'Do you like reading books?'},transcript:'I enjoy reading.'}]}));
const saved = JSON.parse(p.storage.get('speakwell-history'))[0];
assert.equal(saved.answers[0].question.text, 'Do you like reading books?');
p.app.showHistory(); assert.match(p.$('history-answers').innerHTML, /I enjoy reading/);
p.app.showView('practice');

// Saving a paused mock includes its graded draft window, without audio data.
p.app.saveHistory({ id: 'mock', mode: 'mock', state: 'paused', topic: { title: 'Mock topic' }, answers: [], report: { ...report('mock'), session_history: [{ id: 'draft', part: 2, question: { text: 'Draft question' }, partial: true }], transcripts: [{ answer_id: 'draft', text: 'Partial answer' }] } });
const mockRecord = JSON.parse(p.storage.get('speakwell-history'))[0];
assert.equal(mockRecord.answers[0].transcript, 'Partial answer'); assert.equal(mockRecord.answers[0].partial, true);
console.log('PASS: top headings, two accents, independent history routes, first-record default, record selection and keyboard navigation, legacy and empty states, report isolation, question snapshots, and usable controls during pending requests.');

// Capture is saved before scoring; historical playback uses the stored Blob.
const media = await harness();
media.app.renderSession(session());
const blob = new Blob([encodeWav([new Float32Array(24000).fill(.2)], 24000)], { type: 'audio/wav' });
await media.app.savePracticeRecording(blob, 1);
assert.equal(media.app.state().history[0].answers[0].question.text, 'Do you like reading books?');
assert.equal((await media.app.recordings.forSession('practice-1'))[0].blob.size, blob.size);
media.app.renderSession(session('complete', { report: report('audio'), answers: [{ id: 'a', question: { id: 'q1', text: 'Do you like reading books?' }, duration: 1, transcript: '' }] }));
media.app.showHistory(); await media.app.mediaReady();
assert.equal(media.$('history-recordings').hidden, false);
const audio = media.$('history-recordings').children[1].children.find(node => node.tagName === 'AUDIO');
assert.ok(audio.src.startsWith('blob:')); assert.equal(audio.controls, false);
assert.ok(!media.$('history-answers').innerHTML.includes('尚无回答转写'));
media.app.showView('practice'); assert.equal(audio.paused, true);
media.app.showHistory(); await media.app.mediaReady();
await media.$('clear-history').onclick(); assert.equal((await media.app.recordings.forSession('practice-1')).length, 0);
assert.equal(media.$('history-recordings').hidden, true);
console.log('PASS: pre-score audio saving, historical playback and download, stopping playback when leaving history, and deleting linked audio with history.');

const racing = await harness([record('one'), record('two')]);
const another = new Blob([encodeWav([new Float32Array(48000).fill(.1)], 24000)], { type: 'audio/wav' });
await racing.app.recordings.save('one', 'q-one', blob, { part: 1 });
await racing.app.recordings.save('two', 'q-two', another, { part: 1 });
racing.app.showHistory(); racing.app.selectHistoryItem('two'); await racing.app.mediaReady();
const selectedAudio = racing.$('history-recordings').children[1].children.find(node => node.tagName === 'AUDIO');
assert.equal(resolveObjectURL(selectedAudio.src).size, another.size, 'a late read of the previous record cannot replace the selected audio');
const failing = await harness(); failing.app.renderSession(session());
failing.app.recordings.save = async () => { throw new Error('Quota exceeded'); };
await failing.app.savePracticeRecording(blob, 1);
assert.equal(failing.$('storage-status').hidden, false); assert.match(failing.$('storage-status').textContent, /保存失败/);
assert.equal(failing.app.state().history.length, 0, 'failed persistence must not claim a saved recording');
empty.app.saveHistory(session('complete', { report: report('empty'), answers: [] }));
assert.equal(empty.app.state().history.length, 0, 'ending without an answer does not create an empty practice record');
console.log('PASS: rapid record switching, recording quota errors, and avoiding empty practice records.');

const mockPreview = await harness();
mockPreview.app.showView('mock');
mockPreview.app.mock.render({ id: 'preview-mock', mode: 'mock', state: 'prompt', phase: 'name', topic: { title: 'Topic' }, progress: { current: 1, answered: 0, total: 7 }, question: null, remaining_seconds: null, report: null });
assert.equal(mockPreview.$('mock-report-section').hidden, false); assert.match(mockPreview.$('mock-report-section').innerHTML, /待评分/);
mockPreview.app.mock.render({ id: 'preview-mock', mode: 'mock', state: 'complete', phase: 'closing', topic: { title: 'Topic' }, progress: { current: 1, answered: 0, total: 7 }, question: null, remaining_seconds: null, report: report('real mock') });
assert.equal(mockPreview.$('mock-report-section').classList.contains('report-placeholder'), false);
assert.match(mockPreview.$('mock-report-section').innerHTML, /real mock grammar feedback/);
console.log('PASS: feedback previews before selection and during practice, four pending criteria, and real report replacement in both modes.');

// Model settings send the chosen provider URL together with the model and key.
const settings = await harness();
const providerUrl = 'https://test-workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
settings.$('settings-nav').onclick();
assert.equal(settings.$('model-custom-fields').hidden, true);
settings.$('model-custom').onclick();
assert.equal(settings.$('model-custom-fields').hidden, false);
assert.equal(settings.$('api-base-url').value, '');
assert.equal(settings.$('audio-model').value, '');
assert.equal(settings.$('api-key').placeholder, '输入自己的 API Key');
settings.$('api-base-url').value = providerUrl;
settings.$('audio-model').value = 'qwen3.8-omni-flash';
settings.$('api-key').value = 'sk-ws-local-placeholder';
settings.enqueue('/api/config', { scoring_enabled: true, model_source: 'custom', custom_configured: true, model: 'qwen3.8-omni-flash', base_url: providerUrl, bank: { part1_topics: 46, part2_topics: 77 } });
await settings.$('settings-form').onsubmit({ preventDefault() {} });
assert.deepEqual(settings.requests.at(-1).body, { model_source: 'custom', api_key: 'sk-ws-local-placeholder', base_url: providerUrl, model: 'qwen3.8-omni-flash' });
assert.equal(settings.$('api-key').value, '');
settings.$('settings-nav').onclick();
assert.equal(settings.$('api-base-url').value, providerUrl);
assert.equal(settings.$('audio-model').value, 'qwen3.8-omni-flash');
assert.ok(![...settings.storage.values()].some(value => value.includes('sk-ws-local-placeholder')));
settings.enqueue('/api/config', { scoring_enabled: true, model_source: 'custom', custom_configured: true, model: 'qwen3.8-omni-flash', base_url: providerUrl, bank: { part1_topics: 46, part2_topics: 77 } });
await settings.$('settings-form').onsubmit({ preventDefault() {} });
assert.ok(!Object.hasOwn(settings.requests.at(-1).body, 'api_key'), 'leaving the key blank preserves the configured secret');
settings.$('settings-nav').onclick();
settings.enqueue('/api/config/test', { ok: true, audio_tested: false });
await settings.$('test-model').onclick();
assert.equal(settings.requests.at(-1).path, '/api/config/test');
assert.equal(settings.$('settings-status').textContent, '模型连接成功');
settings.$('model-default').onclick();
assert.equal(settings.$('model-custom-fields').disabled, true);
settings.enqueue('/api/config', { scoring_enabled: true, model_source: 'default', custom_configured: false, model: 'site-model', bank: { part1_topics: 46, part2_topics: 77 } });
await settings.$('settings-form').onsubmit({ preventDefault() {} });
assert.deepEqual(settings.requests.at(-1).body, { model_source: 'default' });
console.log('PASS: provider URL settings, Qwen model selection, preserving the saved key and clearing it from the form.');

async function until(predicate, label) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await flush(); }
  assert.fail(label);
}

// A Part card starts exactly one random practice without a separate start step.
assert.equal(html.includes('id="start-practice"'), false);
for (const part of [1, 2, 3]) {
  const direct = await harness();
  assert.equal(direct.requests.some(r => r.path === '/api/sessions'), false);
  direct.enqueue('/api/sessions', session('awaiting_answer', { part, id: 'direct-' + part }));
  await direct.staticNodes.find(n => n.dataset.part === String(part)).onclick();
  const draws = direct.requests.filter(r => r.path === '/api/sessions');
  assert.equal(draws.length, 1);
  assert.deepEqual(draws[0].body, { part });
  assert.equal(direct.app.state().session.part, part);
  assert.match(direct.$('question-content').innerHTML, /Do you like reading books/);
  assert.equal(direct.spoken.length, 1);
  assert.equal(direct.tracks.length, 0, 'A card click must not start recording');
}

// Switching Parts while a draw is pending keeps the newest selection visible.
const rapidPart = await harness(), firstDraw = deferred();
rapidPart.enqueue('/api/sessions', firstDraw.promise);
const firstPartTask = rapidPart.staticNodes.find(n => n.dataset.part === '1').onclick();
await until(() => rapidPart.requests.some(r => r.path === '/api/sessions'), 'first card draw starts');
rapidPart.enqueue('/api/sessions', session('awaiting_answer', { id: 'latest-part3', part: 3 }));
await rapidPart.staticNodes.find(n => n.dataset.part === '3').onclick();
rapidPart.enqueue('/api/sessions/old-part1/cancel', session('cancelled', { id: 'old-part1' }));
firstDraw.resolve(session('awaiting_answer', { id: 'old-part1' }));
await firstPartTask;
await until(() => rapidPart.requests.some(r => r.path.endsWith('/cancel')), 'stale draw is cancelled');
assert.equal(rapidPart.app.state().session.id, 'latest-part3');
assert.equal(rapidPart.app.state().session.part, 3);
assert.equal(rapidPart.spoken.length, 1, 'Only the latest Part should be read');
assert.equal(rapidPart.requests.some(r => r.path.endsWith('/answer') || r.path.endsWith('/end')), false);
console.log('PASS: each Part card draws immediately without automatic recording, and rapid Part changes cannot overwrite the newest question.');

const part3 = extra => session('awaiting_answer', { part: 3, progress: { current: 1, total: 6, answered: 0 }, ...extra });
const completed3 = extra => part3({ state: 'complete', report: report('ended'), answers: [{ id: 'answer-q1', question: { id: 'q1', text: 'Do you like reading books?' }, duration: 1, transcript: 'I enjoy reading.' }], ...extra });

// Stops retain the current answer; re-recording replaces it and makes no
// scoring request. Part 2 reads only the title and never opens a microphone.
assert.equal(html.includes('id="auto-listen"'), false);
assert.equal(html.includes('id="auto-stop"'), false);
assert.equal(html.includes('id="end-session"'), false);
assert.equal(html.includes('id="text-answer"'), false);
assert.equal(html.includes('id="submit-text"'), false);
assert.equal(html.includes('id="playback" controls'), false);
const manual = await harness();
manual.enqueue('/api/sessions',session('awaiting_answer',{part:2,question:{id:'q1',text:'Describe a place you like.',cue_points:['NEVER READ THE CUE POINT']}}));
await manual.staticNodes.find(n => n.dataset.part === '2').onclick();
assert.equal(manual.spoken[0].text,'Describe a place you like.'); assert.equal(manual.tracks.length,0);
assert.equal(manual.$('score-practice').disabled,true);
for (const seconds of [1,2]) {
  await manual.app.startRecording(); manual.emit(seconds);
  const savedClip = manual.app.whenSaved(); manual.$('stop-recording').onclick(); await savedClip;
  assert.equal(manual.requests.filter(r=>r.path.endsWith('/answer') || r.path.endsWith('/end')).length,0);
  assert.equal(manual.app.state().session.question.id,'q1'); assert.equal(manual.$('score-practice').disabled,false);
  assert.equal(manual.$('record-button').textContent,'重新录音');
}
const recordedClips = await manual.app.recordings.forSession('practice-1');
assert.equal(recordedClips.length,1); assert.equal(recordedClips[0].duration,2);
await manual.app.startRecording();manual.emit(.1);const shortTake=manual.app.whenSaved();manual.$('stop-recording').onclick();await shortTake;
assert.equal((await manual.app.recordings.forSession('practice-1'))[0].duration,2);
assert.equal(manual.$('playback-controls').hidden,false);
manual.$('question-rate').value='1.5'; manual.$('question-rate').onchange();
assert.equal(manual.$('playback').playbackRate,1);
assert.equal(manual.$('mock-question-rate').value,'1.5');
manual.$('playback').duration=40; manual.$('playback').currentTime=10; manual.$('playback').ontimeupdate();
assert.equal(manual.$('playback-seek').value,'25');
manual.$('playback-seek').value='50';manual.$('playback-seek').oninput();assert.equal(manual.$('playback').currentTime,20);
manual.enqueue('/api/sessions/practice-1/answer',session('complete',{part:2,can_continue_part3:true,report:report('chosen recording'),answers:[{id:'a',question:{id:'q1',text:'Describe a place you like.'},duration:2}]}));
await manual.$('score-practice').onclick();
const chosen = manual.requests.find(r=>r.path.endsWith('/answer')).body;
assert.equal(chosen.end_session,true);assert.equal(chosen.allow_part3,true);
assert.equal(manual.$('continue-part3').disabled,false);assert.equal(manual.$('finish-part2').disabled,false);
assert.equal(Buffer.from(chosen.audio,'base64').readUInt32LE(40),24000*2*2);
assert.equal(manual.$('part3-choice').hidden,false);assert.equal(manual.spoken.length,1);

// Clicking Score while still recording drains frames (including a missing
// worklet acknowledgement) and submits exactly one final answer.
for (const droppedStop of [false,true]) {
 const end = await harness([], '', {droppedStop}); end.app.renderSession(part3());
 await end.app.startRecording();end.emit();end.enqueue('/api/sessions/practice-1/answer',completed3());
 await end.$('score-practice').onclick();
 assert.equal(end.requests.filter(r=>r.body).length,1);
 assert.equal(end.requests.at(-1).body.end_session,true);assert.equal(end.app.state().busy,false);
 assert.ok(end.tracks.every(t=>t.stopped));assert.equal(end.spoken.length,0);
}

// Leaving without Score saves the draft and cancels without grading.
const leaving = await harness();leaving.app.renderSession(part3());await leaving.app.startRecording();leaving.emit();
leaving.enqueue('/api/sessions/practice-1/cancel',{...part3(),state:'cancelled'});
leaving.$('history-nav').onclick();assert.equal(leaving.app.state().view,'history');
await until(()=>leaving.requests.some(r=>r.path.endsWith('/cancel')),'leaving cancels without scoring');
assert.equal(leaving.requests.some(r=>r.path.endsWith('/answer') || r.path.endsWith('/end')),false);
assert.equal((await leaving.app.recordings.forSession('practice-1')).length,1);
assert.ok(leaving.tracks.every(t=>t.stopped));

// Once explicitly requested, scoring continues across navigation, and cannot
// replace a newly drawn question when its old response finally arrives.
const late = await harness();late.app.renderSession(part3());await late.app.startRecording();late.emit();
const savedDraft = late.app.whenSaved();late.$('stop-recording').onclick();await savedDraft;
const held = deferred();late.enqueue('/api/sessions/practice-1/answer',held.promise);
const oldGrade = late.$('score-practice').onclick();await until(()=>late.requests.some(r=>r.path.endsWith('/answer')),'score starts');
assert.equal(late.$('report-section').getAttribute('aria-busy'),'true');
assert.ok(late.$('report-section').classList.contains('is-grading'));
late.app.showHistory();late.app.showView('practice');
late.enqueue('/api/sessions',session('awaiting_answer',{id:'practice-new',part:2}));await late.staticNodes.find(n=>n.dataset.part==='2').onclick();
held.resolve(completed3());await oldGrade;
assert.equal(late.app.state().session.id,'practice-new');assert.equal(late.app.state().busy,false);
assert.equal(late.$('report-section').getAttribute('aria-busy'),'false');
assert.equal(late.$('report-section').classList.contains('is-grading'),false);
assert.ok(late.app.state().history.some(r=>r.id==='practice-1'&&r.state==='complete'));
assert.equal(late.requests.some(r=>r.path.endsWith('/cancel')),false);

// Leaving during mock answer submission freezes capture immediately and
// pauses after the accepted mutation, with no next question spoken.
const mockLeaving = await harness(); mockLeaving.app.showView('mock');
const mockState = (status, extra = {}) => ({ id: 'mock-interrupt', mode: 'mock', state: status, phase: 'part1', revision: 1, question: { id: 'm1', part: 1, text: 'Question one?' }, prompt: 'Question one?', progress: { current: 1, part1_total: 3, part3_total: 3, answered: 0, total: 7 }, topic: { title: 'Mock' }, draft_duration: 0, remaining_seconds: null, report: null, ...extra });
const voiceResume = await harness(); voiceResume.app.showView('mock');
voiceResume.app.mock.render(mockState('listening'));
const examVoiceButtons = voiceResume.staticNodes.filter(n => n.dataset.voiceProfile);
assert.ok(examVoiceButtons.every(n => n.disabled), 'Every examiner choice locks during an active mock');
const selectedBefore = voiceResume.app.examiner.profile.id;
examVoiceButtons.find(n => n.dataset.voiceProfile === 'en-US-male').onclick();
assert.equal(voiceResume.app.examiner.profile.id, selectedBefore);
voiceResume.app.mock.suspended = true;
voiceResume.app.mock.render(mockState('paused', { phase: 'part2', remaining_seconds: 100, draft_duration: 20 }));
voiceResume.app.mock.busy = true; voiceResume.app.mock.controls();
assert.ok(examVoiceButtons.every(n => !n.disabled), 'A paused mock can choose a voice while its feedback finishes');
const heldSession = voiceResume.app.mock.session, requestCount = voiceResume.requests.length;
examVoiceButtons.find(n => n.dataset.voiceProfile === 'en-US-male').onclick();
assert.equal(voiceResume.app.examiner.profile.id, 'en-US-male');
assert.equal(voiceResume.app.mock.session, heldSession);
assert.equal(voiceResume.app.mock.busy, true, 'Voice selection does not cancel the pending pause operation');
assert.equal(voiceResume.requests.length, requestCount, 'Voice selection neither restarts nor submits another pause');
voiceResume.app.mock.busy = false;
voiceResume.enqueue('/api/mock/mock-interrupt/resume', mockState('listening', { phase: 'part2', revision: 2, remaining_seconds: 100, draft_duration: 20 }));
await voiceResume.app.mock.resume();
assert.equal(voiceResume.app.mock.session.id, heldSession.id);
assert.equal(voiceResume.app.mock.session.question.id, heldSession.question.id);
assert.equal(voiceResume.app.mock.audio.window.maxSeconds, 100);
assert.ok(examVoiceButtons.every(n => n.disabled), 'Resuming locks the newly chosen voice');
assert.equal(voiceResume.requests.filter(r => r.path === '/api/mock').length, 0);
await voiceResume.app.mock.closeCapture();
console.log('PASS: active mock voice lock, changing a voice during pause scoring, and resuming the same question with the remaining Part 2 time.');
mockLeaving.app.mock.render(mockState('listening')); await mockLeaving.app.mock.openCapture(); mockLeaving.app.mock.beginAnswer(); mockLeaving.emit();
const heldMockAnswer = deferred(); mockLeaving.enqueue('/api/mock/mock-interrupt/answer', heldMockAnswer.promise);
const mockSubmitting = mockLeaving.app.mock.finishAnswer(); await flush();
mockLeaving.enqueue('/api/mock/mock-interrupt/pause', mockState('paused', { revision: 3, report: report('paused') }));
mockLeaving.$('history-nav').onclick(); assert.equal(mockLeaving.app.state().view, 'history');
assert.equal(mockLeaving.$('practice-nav').disabled, false);
heldMockAnswer.resolve(mockState('prompt', { revision: 2, prompt: 'Do not read question two.', question: { id: 'm2', text: 'Question two?' } }));
await mockSubmitting; await mockLeaving.app.mock.pauseTask;
assert.equal(mockLeaving.app.mock.session.state, 'paused'); assert.equal(mockLeaving.spoken.length, 0);
assert.ok(mockLeaving.tracks.every(t => t.stopped)); assert.equal(mockLeaving.app.state().view, 'history');
assert.equal((await mockLeaving.app.recordings.forSession('mock-interrupt')).length, 1);

// Response loss recovery belongs to the in-flight mock operation. Pausing
// waits for the recovered revision, so no concurrent/stale pause is sent.
const recovered = await harness(); recovered.app.showView('mock');
recovered.app.mock.render(mockState('listening')); await recovered.app.mock.openCapture(); recovered.app.mock.beginAnswer(); recovered.emit();
const lost = deferred(), lookup = deferred(); recovered.enqueue('/api/mock/mock-interrupt/answer', lost.promise);
const recoveredSubmission = recovered.app.mock.finishAnswer(); await flush();
recovered.enqueue('/api/mock/mock-interrupt', lookup.promise); lost.reject(new Error('Response lost')); await flush();
recovered.enqueue('/api/mock/mock-interrupt/pause', mockState('paused', { revision: 3, report: report('recovered pause') }));
recovered.app.showHistory(); await flush();
assert.equal(recovered.requests.some(r => r.path.endsWith('/pause')), false);
lookup.resolve(mockState('prompt', { revision: 2 })); await recoveredSubmission; await recovered.app.mock.pauseTask;
assert.equal(recovered.requests.find(r => r.path.endsWith('/pause')).body.revision, 2);
assert.equal(recovered.spoken.length, 0); assert.equal(recovered.app.mock.session.state, 'paused');
console.log('PASS: ending the first Part 3 recording, missing worklet stop acknowledgement, ending during submission, immediate navigation, preserved partial audio, late mic permission, Part/accent/back navigation, stale-response isolation, and mock pause during an in-flight answer.');

// Next commits an accepted take without scoring; Score aggregates all takes.
const continuous = await harness();
const p1State = (answered, extra = {}) => session('awaiting_answer', { selection:'random',question:{id:'p1-q'+(answered+1),text:'Part 1 question '+(answered+1)+'?'}, progress:{current:answered+1,answered,total:null},answers:Array.from({length:answered},(_,i)=>({id:'p1-a'+i,question:{id:'p1-q'+(i+1),text:'Question '+(i+1)},transcript:'Answer '+i})),...extra });
continuous.enqueue('/api/sessions',p1State(0));await continuous.app.startPractice();
for(let i=1;i<=3;i++) {
 await continuous.app.startRecording();continuous.emit();const kept=continuous.app.whenSaved();continuous.$('stop-recording').onclick();await kept;
 assert.equal(continuous.spoken.length,i);
 assert.ok(continuous.$('report-section').classList.contains('report-placeholder'));
 if(i<3){continuous.enqueue('/api/sessions/practice-1/next',p1State(i));await continuous.$('next-question').onclick();assert.equal(continuous.requests.at(-1).body.question_id,'p1-q'+i);assert.ok(continuous.requests.at(-1).body.request_id);assert.ok(continuous.requests.at(-1).body.audio);}
}
continuous.enqueue('/api/sessions/practice-1/answer',p1State(3,{state:'complete',report:report('three answers')}));
await continuous.$('score-practice').onclick();
assert.match(continuous.$('report-section').innerHTML,/本轮 3 题综合反馈/);
assert.equal(continuous.spoken.length,3);assert.equal(continuous.requests.filter(r=>r.body?.end_session).length,1);
continuous.enqueue('/api/sessions/practice-1/next', session('awaiting_answer', {id:'after-score',question:{id:'new-round-q',text:'Another question?'}}));
await continuous.$('next-question').onclick();
assert.equal(continuous.app.state().session.id, 'after-score');
assert.equal(continuous.$('record-button').disabled, false);
assert.ok(continuous.app.state().history.some(item => item.id==='practice-1' && item.report));
console.log('PASS: four voice cards, manual microphone permission, Part 2 title-only speech, reusable takes, explicit aggregate scoring, next-question commits, custom playback speed/seek, no grading on navigation, and background score isolation.');

// Next is available before recording in all Parts, including Part 2.
for (const part of [1,2,3]) {
 const skip = await harness(); skip.app.renderSession(session('awaiting_answer',{part}));
 assert.equal(skip.$('next-question').hidden,false);assert.equal(skip.$('next-question').disabled,false);
 skip.enqueue('/api/sessions/practice-1/next',session('awaiting_answer',{part,question:{id:'q2',text:'Next question?'}}));
 await skip.$('next-question').onclick();
 assert.equal(skip.app.state().session.question.id,'q2');assert.equal(skip.tracks.length,0);
 assert.equal(skip.requests.at(-1).body.audio,undefined);assert.ok(skip.requests.at(-1).body.request_id);
 assert.equal(skip.requests.some(r=>r.path.endsWith('/answer')||r.path.endsWith('/end')),false);
 assert.ok(skip.$('report-section').classList.contains('report-placeholder'));
}

// A click while recording saves the current clip before asking for Next.
for (const part of [1,2,3]) {
 const during = await harness();during.app.renderSession(session('awaiting_answer',{part}));
 await during.app.startRecording();during.emit();
 assert.equal(during.$('next-question').disabled,false);
 during.enqueue('/api/sessions/practice-1/next',session('awaiting_answer',{part,question:{id:'q2',text:'Next question?'},answers:[{id:'saved-q1',question:{id:'q1',text:'Do you like reading books?'},duration:1}]}));
 await during.$('next-question').onclick();
 assert.ok(during.tracks.every(track=>track.stopped));assert.equal(during.app.state().recording,false);
 assert.equal(Buffer.from(during.requests.at(-1).body.audio,'base64').readUInt32LE(40),24000*2);
 assert.equal((await during.app.recordings.forSession('practice-1')).length,1);
 assert.equal(during.app.state().session.question.id,'q2');assert.equal(during.$('score-practice').disabled,false);
}

// Retry uses the exact same operation and recording after a lost response.
const retryNext = await harness();retryNext.app.renderSession(session());
await retryNext.app.startRecording();retryNext.emit();retryNext.$('stop-recording').onclick();await retryNext.app.whenSaved();
const failedNext = deferred();retryNext.enqueue('/api/sessions/practice-1/next',failedNext.promise);
const failedTask=retryNext.$('next-question').onclick();await until(()=>retryNext.requests.some(r=>r.path.endsWith('/next')),'Next request starts');
failedNext.reject(new Error('Connection interrupted'));await failedTask;
assert.equal(retryNext.$('next-question').disabled,false);assert.equal(retryNext.$('next-question').textContent,'重试换题');
assert.equal(retryNext.$('record-button').disabled,true);assert.equal(retryNext.$('score-practice').disabled,true);
const retryBody=retryNext.requests.at(-1).body;
retryNext.enqueue('/api/sessions/practice-1/next',session('awaiting_answer',{question:{id:'q2',text:'Recovered question?'}}));
await retryNext.$('next-question').onclick();
assert.deepEqual(retryNext.requests.at(-1).body,retryBody);assert.equal(retryNext.app.draft(),null);
assert.equal(retryNext.app.state().session.question.id,'q2');

// Next interrupts an examiner question and only reads the new question.
const skipSpeech=await harness([], '', {holdSpeech:true});skipSpeech.enqueue('/api/sessions',session());
const firstSpeech=skipSpeech.app.startPractice();await until(()=>skipSpeech.spoken.length===1,'first speech starts');
assert.equal(skipSpeech.$('next-question').disabled,false);
skipSpeech.enqueue('/api/sessions/practice-1/next',session('awaiting_answer',{question:{id:'q2',text:'New spoken question?'}}));
const nextSpeech=skipSpeech.$('next-question').onclick();await until(()=>skipSpeech.spoken.length===2,'new speech starts');
skipSpeech.spoken[1].onend();await nextSpeech;await firstSpeech;
assert.equal(skipSpeech.app.state().session.question.id,'q2');assert.equal(skipSpeech.tracks.length,0);
assert.equal(skipSpeech.$('record-button').disabled,false);

// Leaving a pending Next saves the accepted audio without reading off-screen.
const hiddenNext=await harness();hiddenNext.app.renderSession(part3());await hiddenNext.app.startRecording();hiddenNext.emit();
const waitingNext=deferred();hiddenNext.enqueue('/api/sessions/practice-1/next',waitingNext.promise);
const hiddenNextTask=hiddenNext.$('next-question').onclick();await until(()=>hiddenNext.requests.some(r=>r.path.endsWith('/next')),'pending Next before leaving');
hiddenNext.enqueue('/api/sessions/practice-1/cancel',{...part3(),state:'cancelled'});
hiddenNext.$('history-nav').onclick();waitingNext.resolve(part3({question:{id:'q2',text:'Do not read off-screen'},answers:[{id:'saved',question:{id:'q1',text:'First question'},duration:1}]}));
await hiddenNextTask;await until(()=>hiddenNext.requests.some(r=>r.path.endsWith('/cancel')),'leaving cancels the next question');
assert.equal(hiddenNext.app.state().view,'history');assert.equal(hiddenNext.spoken.length,0);
assert.equal((await hiddenNext.app.recordings.forSession('practice-1')).length,1);
hiddenNext.$('practice-nav').onclick();
assert.equal(hiddenNext.app.state().session.question.id,'q2');
hiddenNext.enqueue('/api/sessions/practice-1/next',part3({id:'resumed-after-leaving',question:{id:'q3',text:'A new question after returning'}}));
await hiddenNext.$('next-question').onclick();
assert.equal(hiddenNext.requests.at(-1).body.question_id,'q2');
assert.equal(hiddenNext.app.state().session.id,'resumed-after-leaving');
console.log('PASS: unanswered Next in all Parts, saving active recordings before Next, retrying an interrupted Next without duplicate submissions, Next after scoring, cancelling old speech, and navigation during Next.');

// The practice loading state survives navigation and is replaced by its result.
const pendingPractice=await harness();pendingPractice.app.renderSession(part3());
await pendingPractice.app.startRecording();pendingPractice.emit();
pendingPractice.$('stop-recording').onclick();await pendingPractice.app.whenSaved();
const practiceResult=deferred();pendingPractice.enqueue('/api/sessions/practice-1/answer',practiceResult.promise);
const pendingPracticeTask=pendingPractice.$('score-practice').onclick();
await until(()=>pendingPractice.requests.some(r=>r.path.endsWith('/answer')),'practice grading begins');
assert.equal(pendingPractice.$('report-section').getAttribute('aria-busy'),'true');
assert.equal(pendingPractice.$('report-section').querySelector('.assessment-status').hidden,false);
pendingPractice.$('history-nav').onclick();pendingPractice.$('practice-nav').onclick();pendingPractice.$('history-nav').onclick();
assert.equal(pendingPractice.$('report-section').getAttribute('aria-busy'),'true');
practiceResult.resolve(completed3());await pendingPracticeTask;
assert.equal(pendingPractice.app.state().view,'history');
assert.equal(pendingPractice.$('report-section').getAttribute('aria-busy'),'false');
assert.match(pendingPractice.$('report-section').innerHTML,/ended grammar feedback/);
pendingPractice.$('practice-nav').onclick();
assert.equal(pendingPractice.app.state().session.state,'complete');

// A transport failure clears the waiting indicator and permits another Score.
const failedPractice=await harness();failedPractice.app.renderSession(part3({answers:[{id:'saved',question:{id:'q1',text:'Question?'},duration:1}]}));
const failedGrade=deferred();failedPractice.enqueue('/api/sessions/practice-1/end',failedGrade.promise);
const failedPracticeTask=failedPractice.$('score-practice').onclick();
await until(()=>failedPractice.requests.some(r=>r.path.endsWith('/end')),'failing grade starts');
assert.equal(failedPractice.$('report-section').getAttribute('aria-busy'),'true');
failedGrade.reject(new Error('Connection interrupted'));await failedPracticeTask;
assert.equal(failedPractice.$('report-section').getAttribute('aria-busy'),'false');
assert.equal(failedPractice.$('report-section').querySelector('.assessment-status').hidden,true);
assert.equal(failedPractice.$('score-practice').disabled,false);
console.log('PASS: visible assessment status, automatic feedback focus, practice grading across navigation, stale result isolation, and clearing the indicator after a failed request.');

// Stop cancels question speech without ending the round or requesting a mic.
// Replaying immediately cannot let an older utterance unlock the controls.
const voiceSample = await harness([], '', { holdSpeech: true });
const indicatorBeforeSample = voiceSample.$('record-indicator').textContent;
voiceSample.$('preview-voice').onclick();
await until(() => voiceSample.spoken.length === 1, 'voice sample starts');
assert.match(voiceSample.$('preview-voice').textContent, /停止试听/);
assert.equal(voiceSample.$('stop-recording').disabled, true, 'a sample must not activate recording Stop');
voiceSample.$('stop-recording').onclick();
assert.equal(voiceSample.app.examiner.speaking, true, 'recording Stop cannot cancel a voice sample');
assert.equal(voiceSample.$('record-indicator').textContent, indicatorBeforeSample);
voiceSample.$('preview-voice').onclick();
assert.equal(voiceSample.app.examiner.speaking, false);
voiceSample.$('preview-voice').onclick();
await until(() => voiceSample.spoken.length === 2, 'new sample starts immediately');
await flush();
assert.match(voiceSample.$('preview-voice').textContent, /停止试听/, 'an old sample cannot clear the newer sample controls');
assert.equal(voiceSample.$('stop-recording').disabled, true);
voiceSample.spoken[0].onend(); await flush();
assert.equal(voiceSample.app.examiner.speaking, true);
voiceSample.$('question-rate').value = '2'; voiceSample.$('question-rate').onchange();
assert.equal(voiceSample.$('playback').playbackRate, 1);
assert.equal(voiceSample.spoken[1].rate, .92, 'question speed does not change a voice sample');
voiceSample.spoken[1].onend(); await flush();
assert.match(voiceSample.$('preview-voice').textContent, /试听声音/);
assert.equal(voiceSample.$('stop-recording').disabled, true);
assert.equal(voiceSample.tracks.length, 0);
assert.equal(voiceSample.requests.filter(r => r.body).length, 0);
voiceSample.$('preview-voice').onclick();
await until(() => voiceSample.spoken.length === 3, 'sample before switching examiner');
voiceSample.staticNodes.find(n => n.dataset.voiceProfile === 'en-US-female').onclick();
assert.equal(voiceSample.app.examiner.speaking, false);
voiceSample.$('preview-voice').onclick();
await until(() => voiceSample.spoken.length === 4, 'new examiner sample starts');
await flush();
assert.equal(voiceSample.spoken[3].voice.name, 'Microsoft Zira');
assert.match(voiceSample.$('preview-voice').textContent, /停止试听/);
assert.equal(voiceSample.$('stop-recording').disabled, true);
voiceSample.spoken[3].onend(); await flush();
console.log('PASS: voice samples use only their own Stop control, rapid sample restarts retain the right state, changing examiner cancels the prior sample, and question speed does not change samples or recordings.');

assert.ok(!html.includes('id="playback-rate"') && !html.includes('id="mock-playback-rate"'));
const questionSpeed = await harness([], '', { holdSpeech: true });
questionSpeed.$('question-rate').value = '.75'; questionSpeed.$('question-rate').onchange();
assert.equal(questionSpeed.$('mock-question-rate').value, '0.75');
assert.equal(questionSpeed.storage.get('speakwell-question-rate'), '0.75');
questionSpeed.enqueue('/api/sessions', session());
const slowQuestion = questionSpeed.app.startPractice();
await until(() => questionSpeed.spoken.length === 1, 'slower question starts');
assert.equal(questionSpeed.spoken[0].rate, .92 * .75);
questionSpeed.$('question-rate').value = '1.5'; questionSpeed.$('question-rate').onchange();
await flush();
assert.equal(questionSpeed.spoken.length,1,'changing speed must never start or restart speech');
questionSpeed.spoken[0].onend();
await slowQuestion;
questionSpeed.$('read-question').onclick();
await until(() => questionSpeed.spoken.length === 2, 'manual replay uses the selected speed');
assert.equal(questionSpeed.spoken[1].rate, .92 * 1.5);
assert.equal(questionSpeed.spoken[1].text, questionSpeed.spoken[0].text);
assert.equal(questionSpeed.$('record-button').disabled, true);
questionSpeed.spoken[1].onend(); await flush();
questionSpeed.$('mock-question-rate').value = '2'; questionSpeed.$('mock-question-rate').onchange();
assert.equal(questionSpeed.$('question-rate').value, '2');
const fastMockQuestion = questionSpeed.app.mock.say('The next mock question.');
assert.equal(questionSpeed.spoken.at(-1).rate, .92 * 2);
questionSpeed.spoken.at(-1).onend(); await fastMockQuestion;
assert.equal(questionSpeed.$('playback').playbackRate, 1);
assert.equal(questionSpeed.$('mock-playback').playbackRate, 1);
assert.equal(questionSpeed.requests.filter(r => r.body).length, 1);
console.log('PASS: synchronized question speeds persist without autoplay, apply on manual replay and mock speech, and keep recordings at original speed.');

const stoppedSpeech = await harness([], '', { holdSpeech: true });
stoppedSpeech.enqueue('/api/sessions', session());
const readingQuestion = stoppedSpeech.app.startPractice();
await until(() => stoppedSpeech.spoken.length === 1, 'question starts reading');
assert.equal(stoppedSpeech.$('stop-recording').disabled, false);
assert.equal(stoppedSpeech.$('record-button').disabled, true);
stoppedSpeech.$('stop-recording').onclick();
stoppedSpeech.$('read-question').onclick();
await until(() => stoppedSpeech.spoken.length === 2, 'question replays after Stop');
await readingQuestion;
assert.equal(stoppedSpeech.$('record-button').disabled, true, 'cancelled speech must not unlock a newer replay');
assert.equal(stoppedSpeech.$('stop-recording').disabled, false);
stoppedSpeech.$('stop-recording').onclick(); await flush();
assert.equal(stoppedSpeech.$('record-button').disabled, false);
assert.equal(stoppedSpeech.app.state().session.id, 'practice-1');
assert.equal(stoppedSpeech.app.state().session.state, 'awaiting_answer');
assert.equal(stoppedSpeech.tracks.length, 0);
assert.equal(stoppedSpeech.requests.filter(r => r.body).length, 1);
await stoppedSpeech.app.startRecording(); stoppedSpeech.emit(1);
stoppedSpeech.$('stop-recording').onclick(); await stoppedSpeech.app.whenSaved();
assert.ok(stoppedSpeech.app.draft()?.audio, 'Stop still saves a recording for the same question');
assert.equal(stoppedSpeech.requests.filter(r => r.body).length, 1, 'Stop never grades automatically');
console.log('PASS: Stop interrupts question speech, immediate replay stays locked until it ends, the same question remains recordable, and Stop saves a take without grading.');

// Changing an examiner keeps the same question and answer instead of cancelling
// the practice round. Replays resolve the selected voice at playback time.
assert.ok(!html.includes('class="voice-free"'));
for (const part of [1, 2, 3]) {
  const changed = await harness();
  changed.enqueue('/api/sessions', session('awaiting_answer', { part }));
  await changed.app.startPractice();
  const original = changed.app.state().session;
  const questionHtml = changed.$('question-content').innerHTML;
  for (const profile of ['en-US-female', 'en-GB-female']) {
    changed.staticNodes.find(n => n.dataset.voiceProfile === profile).onclick();
    assert.equal(changed.app.state().session, original);
    assert.equal(changed.$('question-content').innerHTML, questionHtml);
    assert.equal(changed.$('read-question').disabled, false);
    changed.$('read-question').onclick(); await flush();
    assert.equal(changed.spoken.at(-1).text, original.question.text);
    assert.equal(changed.spoken.at(-1).voice.lang, profile.slice(0, 5));
    assert.match(changed.spoken.at(-1).voice.name, /Female|Zira/);
  }
  await changed.app.startRecording(); changed.emit();
  changed.staticNodes.find(n => n.dataset.voiceProfile === 'en-US-male').onclick();
  await changed.app.whenSaved();
  assert.ok(changed.app.draft()?.audio, 'switching voices saves the active take');
  assert.equal(changed.app.state().session, original);
  assert.equal(changed.$('read-question').disabled, false);
  assert.equal(changed.$('score-practice').disabled, false);
  changed.$('read-question').onclick(); await flush();
  assert.equal(changed.spoken.at(-1).voice.name, 'Microsoft David');
  assert.equal(changed.tracks.length, 1, 'replaying never opens another microphone');
  assert.ok(changed.tracks.every(track => track.stopped));
  assert.equal(changed.requests.filter(r => r.body).length, 1, 'voice changes never cancel or grade the session');
}
const changedDuringSpeech = await harness([], '', { holdSpeech: true });
changedDuringSpeech.enqueue('/api/sessions', session());
const oldQuestionSpeech = changedDuringSpeech.app.startPractice();
await until(() => changedDuringSpeech.spoken.length === 1, 'old examiner starts');
changedDuringSpeech.staticNodes.find(n => n.dataset.voiceProfile === 'en-US-female').onclick();
assert.equal(changedDuringSpeech.$('read-question').disabled, false);
changedDuringSpeech.$('read-question').onclick();
await until(() => changedDuringSpeech.spoken.length === 2, 'new examiner replays');
await oldQuestionSpeech;
assert.equal(changedDuringSpeech.$('record-button').disabled, true, 'old speech cannot unlock a new examiner replay');
assert.equal(changedDuringSpeech.spoken[1].voice.name, 'Microsoft Zira');
changedDuringSpeech.spoken[1].onend(); await flush();
assert.equal(changedDuringSpeech.$('read-question').disabled, false);
assert.equal(changedDuringSpeech.app.state().session.state, 'awaiting_answer');
assert.equal(changedDuringSpeech.requests.filter(r => r.body).length, 1);
console.log('PASS: all practice Parts retain their question and take when changing examiner voices, replay with the newly selected voice, and safely cancel older speech without ending or grading the session.');

// Full mocks finish automatically, then keep grading across view changes.
// No navigation can send pause, re-read a question, or clear the same result.
const auto = await harness(); auto.app.showView('mock');
const autoState = (status, extra = {}) => mockState(status, { id: 'mock-auto', phase: 'closing', question: null, prompt: 'Thank you. That is the end of the speaking mock test.', answers: [{ id: 'm-answer', part: 3, question: { id: 'last-q', text: 'Last question?' }, duration: 1 }], ...extra });
auto.app.mock.render(mockState('listening', { id: 'mock-auto', phase: 'part3' }));
await auto.app.mock.openCapture(); auto.app.mock.beginAnswer(); auto.emit();
const finalGrade = deferred(); auto.enqueue('/api/mock/mock-auto/answer', autoState('prompt', { revision: 2 }));
auto.enqueue('/api/mock/mock-auto/ready', finalGrade.promise);
const finishMock = auto.app.mock.finishAnswer();
await until(() => auto.app.mock.grading, 'mock starts grading automatically');
assert.equal(auto.$('mock-report-section').getAttribute('aria-busy'),'true');
assert.ok(auto.$('mock-report-section').classList.contains('is-grading'));
assert.equal(auto.$('mock-pause').hidden, true); assert.match(auto.$('mock-status').textContent, /评分中/);
auto.$('practice-nav').onclick(); auto.$('history-nav').onclick(); auto.$('mock-nav').onclick();
assert.equal(auto.app.mock.session.id, 'mock-auto'); assert.equal(auto.app.mock.grading, true);
assert.match(auto.$('mock-status').textContent, /评分中/);
const fullReport = { ...report('full exam'), status: 'assessed', overall: { display_band: 6.5 }, covered_parts: [1, 2, 3] };
finalGrade.resolve(autoState('complete', { revision: 3, report: fullReport })); await finishMock;
assert.equal(auto.app.mock.session.state, 'complete'); assert.equal(auto.app.mock.grading, false);
assert.equal(auto.$('mock-report-section').getAttribute('aria-busy'),'false');
assert.equal(auto.$('mock-report-section').classList.contains('is-grading'),false);
assert.match(auto.$('mock-report-section').innerHTML, /6.5/); assert.match(auto.$('mock-status').textContent, /评分已完成/);
assert.equal(auto.requests.some(r => r.path.endsWith('/pause')), false);
assert.equal(auto.requests.filter(r => r.path.endsWith('/ready')).length, 1);
assert.equal(auto.spoken.filter(u => u.text.includes('Thank you.')).length, 1);

// A result arriving while the mock page is hidden is saved and ready on return.
const away = await harness(); away.app.showView('mock'); away.app.mock.render(autoState('prompt'));
const hiddenGrade = deferred(); away.enqueue('/api/mock/mock-auto/ready', hiddenGrade.promise);
const hiddenTask = away.app.mock.complete({ skipClosing: true });
await until(() => away.app.mock.grading, 'grading before leaving the mock page');
away.$('practice-nav').onclick(); away.$('history-nav').onclick();
assert.equal(away.app.mock.grading, true);
hiddenGrade.resolve(autoState('complete', { report: fullReport })); await hiddenTask;
assert.equal(away.app.state().view, 'history');
const savedBackground = JSON.parse(away.storage.get('speakwell-history')).find(item => item.id === 'mock-auto');
assert.equal(savedBackground.report.overall.display_band, 6.5);
away.$('mock-nav').onclick();
assert.equal(away.app.mock.session.id, 'mock-auto');
assert.match(away.$('mock-report-section').innerHTML, /6.5/);
assert.equal(away.requests.filter(r => r.path === '/api/mock').length, 0);
assert.equal(away.requests.some(r => r.path.endsWith('/pause')), false);

// Cancelling the closing voice (or its failure) still submits final scoring.
for (const cancel of [true, false]) {
  const closing = await harness([], '', { holdSpeech: true }); closing.app.showView('mock');
  closing.app.mock.render(autoState('prompt')); closing.enqueue('/api/mock/mock-auto/ready', autoState('complete', { report: fullReport }));
  const task = closing.app.mock.complete();
  if (cancel) closing.app.showView('practice');
  else { await until(() => closing.spoken.length === 1, 'closing voice starts'); closing.spoken[0].onerror(); }
  await task;
  assert.equal(closing.app.mock.session.state, 'complete'); assert.equal(closing.requests.some(r => r.path.endsWith('/pause')), false);
  if (cancel) { assert.equal(closing.spoken.length, 0); assert.equal(closing.app.state().view, 'practice'); }
}

// Restore the existing server session after a refresh. A failed report can
// retry original audio while the user browses elsewhere; it never starts over.
const failureReport = { ...report('failed'), status: 'input_error', overall: { display_band: null }, limitations: ['无法连接音频接口，请检查网络后重新评估。'] };
const resumeGrade = await harness([record('mock-auto', { mode: 'mock', report: failureReport })]);
resumeGrade.enqueue('/api/mock/mock-auto', autoState('complete', { report: failureReport })); resumeGrade.app.showView('mock'); await resumeGrade.app.mock.restoreTask;
assert.match(resumeGrade.$('mock-report-section').innerHTML, /评分未完成/);
assert.match(resumeGrade.$('mock-status').textContent, /无需重练/);
resumeGrade.app.mock.bridge.config = () => ({ scoring_enabled: true });
const regrade = deferred(); resumeGrade.enqueue('/api/mock/mock-auto/retry', regrade.promise);
const retryTask = resumeGrade.app.mock.retry(); resumeGrade.app.showView('history'); resumeGrade.app.showView('mock');
assert.equal(resumeGrade.app.mock.grading, true); assert.match(resumeGrade.$('mock-status').textContent, /评分中/);
regrade.resolve(autoState('complete', { report: fullReport })); await retryTask;
assert.match(resumeGrade.$('mock-report-section').innerHTML, /6.5/);
assert.equal(resumeGrade.spoken.length, 0); assert.equal(resumeGrade.requests.filter(r => r.body).length, 1);

const pendingRestore = await harness([record('mock-auto', { mode: 'mock', state: 'grading', report: null })]);
pendingRestore.enqueue('/api/mock/mock-auto', autoState('complete'));
pendingRestore.enqueue('/api/mock/mock-auto', autoState('complete', { report: fullReport }));
pendingRestore.app.showView('mock'); await pendingRestore.app.mock.restoreTask;
assert.equal(pendingRestore.requests.filter(r => r.body).length, 0);
assert.match(pendingRestore.$('mock-report-section').innerHTML, /6.5/);
console.log('PASS: continuous Part 1 with end-only aggregate feedback, topic exhaustion, automatic mock final grading, background grading across navigation, cancelled closing speech, clear failed reports, retrying original answers, and restoring pending or completed scoring.');

assert.ok(!html.includes('学习空间'));
assert.ok(!html.includes('id="model-status"'));
assert.ok(!html.includes('id="bank-dialog"'));
assert.ok(html.includes('id="p3-count">435'));
assert.match(html, /class="playback-speed"><a id="download-audio"/);
const renamed = await harness([record('old-label',{topic:{title:'连续练习'}})],'#history');
assert.match(renamed.$('history-list').children[0].innerHTML,/随机题目/);
assert.ok(!html.includes('id="history-detail-title"'));
assert.ok(!html.includes('id="history-detail-meta"'));
const bankPage=await harness();
await bankPage.$('bank-nav').onclick();
assert.equal(bankPage.location.hash,'#bank');assert.equal(bankPage.$('bank-view').hidden,false);
assert.equal(bankPage.$('practice-view').hidden,true);assert.equal(bankPage.$('setup-deck').hidden,true);
assert.equal(bankPage.$('bank-nav').getAttribute('aria-current'),'page');
assert.match(bankPage.$('bank-list').innerHTML,/Do you enjoy reading/);
bankPage.$('bank-p3').onclick();assert.match(bankPage.$('bank-list').innerHTML,/Why do people read/);
bankPage.app.showView('history');bankPage.location.hash='#bank';bankPage.events.get('popstate')[0]();
assert.equal(bankPage.app.state().view,'bank');assert.equal(bankPage.requests.filter(r=>r.path==='/api/topics').length,1);
const directBank=await harness([],'#bank');await directBank.app.bankReady();
assert.equal(directBank.$('bank-view').hidden,false);assert.match(directBank.$('bank-list').innerHTML,/Books/);
console.log('PASS: full-page bank navigation, direct/back routes, Part 3 bank questions and count, clearer legacy history labels, no top breadcrumbs/model button, and download before playback speed.');

const bilingualBank = {part1:[{id:'p1-photo',title:'Photography 摄影',status:'新题',questions:[{text:'Do you enjoy taking photos?'}]}],part2:[{id:'p2-photo',title:'喜欢拍照的人',status:'新题',prompt:'Describe a person you know who really likes taking photos',cue_points:['Who this person is'],part3:[{text:'Why are cameras popular?'}]}]};
const bilingual = await harness([], '#bank', {bank:bilingualBank});await bilingual.app.bankReady();
assert.match(bilingual.$('bank-list').innerHTML,/摄影/);assert.match(bilingual.$('bank-list').innerHTML,/Photography/);
bilingual.$('bank-search').value='照片';bilingual.$('bank-search').oninput();assert.match(bilingual.$('bank-list').innerHTML,/p1-photo/);bilingual.$('bank-search').value='';
for(const part of [2,3]){
  bilingual.$('bank-p'+part).onclick();
  assert.match(bilingual.$('bank-list').innerHTML,/A person you know who really likes taking photos/);
  for(const query of ['拍照','PHO','person photos','喜欢 拍照']){
    bilingual.$('bank-search').value=query;bilingual.$('bank-search').oninput();
    assert.match(bilingual.$('bank-list').innerHTML,/data-topic-id="p2-photo"/);
  }
  bilingual.$('bank-search').value='unrelatedkeyword';bilingual.$('bank-search').oninput();assert.match(bilingual.$('bank-list').innerHTML,/没有找到/);
  bilingual.$('bank-search').value='';bilingual.$('bank-search').oninput();
}
const previousPaused=await harness([record('previous-mock',{mode:'mock',state:'paused'})]);
previousPaused.app.showView('mock');await previousPaused.app.mock.restoreTask;
assert.equal(previousPaused.app.mock.session,null);
assert.equal(previousPaused.$('start-mock').hidden,false);assert.equal(previousPaused.$('mock-resume').hidden,true);assert.equal(previousPaused.$('mock-restart').hidden,true);
assert.equal(previousPaused.requests.some(r=>r.path==='/api/mock/previous-mock'),false);
assert.equal(auto.$('start-mock').hidden,false);assert.equal(auto.$('mock-restart').hidden,true);
console.log('PASS: bilingual topic headings, Chinese/three-letter/multiple-word searches in all topic views, and a fresh Start button after a previous paused or finished mock.');
