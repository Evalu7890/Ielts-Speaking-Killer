import { encodeWav, toBase64, VOICE_PROFILES, ExaminerVoice, LocalSpeechPlayer, RecordingStore } from './audio.mjs';
import { MockExam } from './mock-exam.js';
import { initSketch } from './handdrawn.mjs';
import { stageCloudAudio } from './account.mjs';

const $ = id => document.getElementById(id);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const names = { FC: '流利性与连贯性', LR: '词汇资源', GRA: '语法多样性与准确性', P: '发音' };
const confidenceNames = { high: '高', medium: '中', low: '低', unavailable: '证据不足' };
let selectedPart = 1, session = null, config = null, busy = false, recording = false, speaking = false;
let finishing = false, preparing = false, practiceRun = null;
let playbackUrl = null, latestAudio = null, bank = null, bankPart = 1, questionToken = 0, speechToken = 0;
let bankSelection = null;
let history = [], historySelectionId = null;
let mock = null, mockActive = false, view = 'practice';
let previewing = false, previewToken = 0;
const questionRates = [.75, 1, 1.25, 1.5, 2];
let questionPlaybackRate = 1;
try { const saved = Number(localStorage.getItem('speakwell-question-rate')); if (questionRates.includes(saved)) questionPlaybackRate = saved; } catch {}
let settingsMode = 'default';
let settingsTestToken = 0;
let practiceReportOwner = null;
const account = globalThis.speakingAccount;
const recordings = account?.recordings || new RecordingStore();
if (account) account.onError = text => storageError(text);
let historyMediaToken = 0, historyMediaPromise = Promise.resolve(), historyMediaUrls = [], historyAudioElements = [];
const examiner = new ExaminerVoice({ requireProfile: true, localSpeech: new LocalSpeechPlayer({ fetchImpl: (path, options) => fetch(path, options) }), onChange: () => refreshVoiceControls() });
try { history = account ? account.history : JSON.parse(localStorage.getItem('speakwell-history') || '[]'); if (!Array.isArray(history)) history = []; history = history.filter(item => item && typeof item.id === 'string'); } catch { history = []; }

async function api(path, body) {
  if (account?.cloud) body = await stageCloudAudio(body, account.request.bind(account));
  const response = await fetch(path, body === undefined ? { cache: 'no-store', signal: AbortSignal.timeout(15000) } : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Practice-Client': '1' }, body: JSON.stringify(body), signal: AbortSignal.timeout(path.endsWith('/next') ? 15000 : 420000) });
  const data = await response.json();
  if (response.status === 401 && account) window.location.replace('/');
  if (!response.ok) throw Object.assign(new Error(data.error || '请求未完成，请重试。'), { status: response.status });
  return data;
}
function message(text, error = false) { $('status-message').textContent = text; $('status-message').classList.toggle('error', error); }
function refreshControls() {
  const active = session?.state === 'awaiting_answer';
  const choosing = session?.state === 'awaiting_part3_choice' || session?.can_continue_part3 === true;
  document.querySelectorAll('[data-part]').forEach(b => { b.disabled = !config; });
  $('record-button').disabled = busy || speaking || preparing || !active || finishing || !!practiceRun?.nextPending;
  $('record-button').disabled ||= recording;
  $('record-button').textContent = practiceRun?.draft ? '重新录音' : '开始录音';
  $('stop-recording').disabled = finishing || !(recording || speaking);
  $('score-practice').disabled = busy || finishing || !!practiceRun?.nextPending || !!practiceRun?.endRequested || !(active || session?.state === 'awaiting_end') || !(recording || practiceRun?.draft || session?.answers?.length);
  $('next-question').hidden = false;
  $('next-question').textContent = practiceRun?.nextPending ? '重试换题' : '下一题 →';
  $('next-question').disabled = !config || !session || busy || finishing || preparing;
  const downloadable = !!playbackUrl && (!!practiceRun?.draft || session?.state === 'complete' && practiceRun?.session?.id === session.id);
  $('download-audio').hidden = false; $('download-audio').setAttribute('aria-disabled', String(!downloadable)); $('download-audio').tabIndex = downloadable ? 0 : -1;
  $('read-question').hidden = false;
  $('read-question').disabled = !active || busy || recording || speaking || preparing || finishing || !!practiceRun?.nextPending;
  $('history-nav').disabled = false;
  $('practice-nav').disabled = false;
  $('continue-part3').disabled = busy || !choosing;
  $('finish-part2').disabled = busy || !choosing;
  $('mock-nav').disabled = false;
  refreshBankSelection();
  refreshVoiceControls();
}
function voiceLocked() {
  if (view === 'mock') return !!(mock?.voiceLocked || examiner.speaking || mock?.capture && mock?.suspended);
  return !!(busy || recording || preparing || speaking || examiner.speaking || mockActive || (session && session.state !== 'complete'));
}
function refreshVoiceControls() {
  const locked = voiceLocked();
  document.querySelectorAll('[data-voice-profile]').forEach(button => {
    const profile = VOICE_PROFILES.find(p => p.id === button.dataset.voiceProfile);
    const available = examiner.available(profile.locale, profile.gender).length;
    const selected = examiner.profile?.id === profile.id;
    const examLocked = view === 'mock' && !!mock?.voiceLocked;
    button.disabled = !available || examLocked;
    button.classList.toggle('voice-locked', examLocked);
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected));
    button.querySelector('small').textContent = available ? selected ? '已选' : '' : '本机未提供';
    button.title = available ? '' : `本机未提供${profile.label}，安装对应语音后刷新页面。`;
  });
  const current = examiner.voice;
  $('preview-voice').disabled = !examiner.ready || !!locked && !previewing;
  $('preview-voice').textContent = previewing ? '■ 停止试听' : '▶ 试听声音';
  if (!previewing) $('voice-status').textContent = current ? '' : '所选声音暂不可用';
}
function stopVoicePreview() {
  if (!previewing) return;
  ++previewToken; previewing = false; examiner.cancel();
  refreshControls(); mock?.controls();
}
async function previewVoice() {
  if (previewing) { stopVoicePreview(); return; }
  if (voiceLocked() || !examiner.ready) return;
  const token = ++previewToken;
  previewing = true; refreshControls(); mock?.controls(); $('voice-status').textContent = '';
  let failure;
  try { await examiner.speak('Hello. What do you usually do in your free time?'); }
  catch (error) { if (error.name !== 'AbortError') failure = error.message; }
  finally { if (token === previewToken) { previewing = false; refreshControls(); mock?.controls(); } }
  if (token === previewToken && failure) $('voice-status').textContent = failure;
}
function setQuestionPlaybackRate(value) {
  questionPlaybackRate = questionRates.includes(Number(value)) ? Number(value) : 1;
  for (const id of ['question-rate', 'mock-question-rate']) $(id).value = String(questionPlaybackRate);
  try { localStorage.setItem('speakwell-question-rate', String(questionPlaybackRate)); } catch {}
}
function selectPart(part) {
  selectedPart = part;
  document.querySelectorAll('[data-part]').forEach(button => {
    const selected = Number(button.dataset.part) === part;
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected));
  });
  if (!session || session.state === 'complete') { $('timer').textContent = part === 2 ? '02:00' : '00:00'; }
}
function renderSession(next) {
  if (!practiceRun || practiceRun.session?.id !== next.id || practiceRun.detached) practiceRun = makePracticeRun();
  practiceRun.session = next;
  session = next;
  selectPart(next.part);
  $('question-label').textContent = `Part ${next.part}${next.part === 2 ? ' · 任务卡' : ''}`;
  $('topic-badge').textContent = next.topic.status || '本季题库';
  $('question-content').classList.remove('empty');
  const q = next.question;
  $('question-content').innerHTML = `<div class="topic-name">${escape(next.topic.title)}</div><h2 class="question-text">${escape(q.text)}</h2>${q.cue_points ? `<div class="cue-label">You should say:</div><ul class="cue-points">${q.cue_points.map(point => `<li>${escape(point)}</li>`).join('')}</ul>` : ''}${next.part === 1 && !next.topic_practice ? `<div class="progress-note">第 ${next.progress.current} 题 · 已答 ${next.progress.answered} 题</div>` : next.part === 3 || next.topic_practice ? `<div class="progress-note">问题 ${next.progress.current} / ${next.progress.total}</div>` : next.part === 2 ? '<div class="progress-note">2 分钟</div>' : '<div class="progress-note"></div>'}`;
  $('question-source').textContent = '';
  $('part3-choice').hidden = !next.can_continue_part3 && next.state !== 'awaiting_part3_choice';
  if (next.can_continue_part3) $('part3-choice-topic').textContent = next.topic.title;
  $('part2-report-section').hidden = true;
  if (next.state === 'awaiting_part3_choice') {
    $('part3-choice-topic').textContent = `当前 Topic：${next.topic.title}`;
    $('record-indicator').textContent = 'Part 2 已完成';
    $('record-hint').textContent = '';
    renderReportPlaceholder();
  } else
  if (next.state === 'complete') {
    $('record-indicator').textContent = '本轮已结束'; $('record-hint').textContent = '';
    if (next.report) { renderReport(next.report, next); saveHistory(next); }
    if (next.part2_result?.report) renderReport(next.part2_result.report, next.part2_result, 'part2-report-section', 'part2-');
  } else if (next.state === 'awaiting_end') {
    $('record-indicator').textContent = '本话题已答完'; $('record-hint').textContent = '';
    renderReportPlaceholder(); message('本话题已答完，可以评分。');
  } else {
    $('record-indicator').textContent = '等待回答'; $('record-hint').textContent = next.part === 2 ? '2 分钟' : '';
    $('timer').textContent = next.part === 2 ? '02:00' : '00:00';
    renderReportPlaceholder();
  }
  refreshControls();
}

function makePracticeRun() { return { session: null, detached: false, endRequested: false, pending: Promise.resolve(), capture: null, stream: null }; }
function currentRun(run) { return !!run && practiceRun === run && !run.detached; }
function practiceRequest(run, path, body) {
  const request = run.pending.catch(() => {}).then(() => api(path, body));
  run.pending = request;
  return request;
}
function receiveSession(run, next) {
  run.session = next;
  if (currentRun(run) && (!run.endRequested || next.state === 'complete')) renderSession(next);
  else if (next.answers?.length || next.report) saveHistory(next);
}
async function acquireMic(run = practiceRun) {
  if (run.stream?.active) return;
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('当前浏览器不支持录音。请使用 Chrome 或 Edge 打开本地地址。');
  const acquired = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  if (!currentRun(run) || run.endRequested) { acquired.getTracks().forEach(track => track.stop()); throw Object.assign(new Error('已停止'), { name: 'AbortError' }); }
  run.stream = acquired;
}
async function releaseMic(run = practiceRun) {
  if (!run) return;
  run.stream?.getTracks().forEach(track => track.stop()); run.stream = null;
  const capture = run.capture; run.capture = null;
  if (capture) {
    clearInterval(capture.timer); clearTimeout(capture.stopTimer);
    if (capture.node) capture.node.port.onmessage = null;
    try { capture.node?.disconnect(); await capture.context.close(); } catch {}
    if (!capture.ready) capture.resolve();
  }
}
async function speak(text, run = practiceRun) {
  if (!currentRun(run) || run.endRequested) return false;
  const token = ++speechToken;
  speaking = true; refreshControls();
  try { await examiner.speak(text, { rate: questionPlaybackRate }); return true; }
  catch (error) { if (currentRun(run) && error.name !== 'AbortError') message(error.message + ' 当前题目已展示，可手动开始录音。', true); return false; }
  finally { if (currentRun(run) && token === speechToken) { speaking = false; refreshControls(); } }
}
async function presentQuestion(run = practiceRun) {
  if (!currentRun(run) || run.endRequested || session?.state !== 'awaiting_answer') return;
  const token = ++questionToken;
  $('record-indicator').textContent = '正在提问';
  const q = session.question;
  await speak(q.text, run);
  if (!currentRun(run) || run.endRequested || token !== questionToken) return;
  $('record-indicator').textContent = '等待回答';
  refreshControls();
}
async function startPractice(choice = null) {
  if (!config) return;
  stopCurrentFlow();
  const run = makePracticeRun(); practiceRun = run;
  renderReportPlaceholder();
  busy = true; $('bank-status').textContent = ''; message(choice ? '正在准备所选话题的练习…' : '正在从题库抽取一道题目…'); refreshControls();
  let created = false;
  try {
    const next = await practiceRequest(run, '/api/sessions', choice ? { part: choice.part, topic_id: choice.topic_id } : { part: selectedPart });
    run.session = next;
    if (!currentRun(run)) return;
    latestAudio = null; $('playback-controls').hidden = true; $('download-audio').hidden = true;
    if (choice) showView('practice', { force: true });
    renderSession(next); message('');
    if (choice) $('studio').scrollIntoView({ behavior: 'smooth', block: 'start' });
    created = true;
  } catch (e) { if (currentRun(run)) { message(e.message, true); if (choice) $('bank-status').textContent = e.message; } }
  finally { if (currentRun(run)) { busy = false; refreshControls(); } }
  if (created && currentRun(run)) await presentQuestion(run);
}
async function startRecording(run = practiceRun) {
  if (!currentRun(run) || run.endRequested || recording || preparing || busy || session?.state !== 'awaiting_answer') return;
  preparing = true; finishing = false; refreshControls();
  let capture;
  try {
    await acquireMic(run);
    const context = new AudioContext({ sampleRate: 24000 });
    capture = { context, node: null, chunks: [], samples: 0, spokenSamples: 0, lastSpeech: 0, lastMeter: 0, started: performance.now(), question: run.session.question };
    capture.finished = new Promise(resolve => { capture.resolve = resolve; }); run.capture = capture; run.captureTask = capture.finished;
    await context.audioWorklet.addModule('/recorder-worklet.js');
    await context.resume();
    if (!currentRun(run) || run.endRequested) { await releaseMic(run); capture.resolve(); return; }
    const node = new AudioWorkletNode(context, 'speaking-recorder', { processorOptions: { maxSeconds: run.session.part === 2 ? 120 : 600 } });
    capture.node = node;
    const source = context.createMediaStreamSource(run.stream);
    const mute = context.createGain(); mute.gain.value = 0;
    source.connect(node); node.connect(mute); mute.connect(context.destination);
    recording = true;
    capture.ready = true;
    node.port.onmessage = event => {
      if (event.data.type === 'done') { void finishRecording(event.data.reason, run, capture); return; }
      if (event.data.type !== 'data') return;
      const data = event.data.data;
      capture.chunks.push(data); capture.samples += data.length;
      const rms = Math.sqrt(data.reduce((n, value) => n + value * value, 0) / data.length);
      if (rms > 0.013) { capture.lastSpeech = capture.samples; capture.spokenSamples += data.length; }
      if (currentRun(run) && capture.samples - capture.lastMeter >= context.sampleRate / 10) {
        capture.lastMeter = capture.samples;
        const level = Math.min(1, rms * 12);
        document.querySelectorAll('#waveform i').forEach((bar, i) => { bar.style.height = `${5 + level * 24 * (0.4 + Math.abs(Math.sin(i * 0.8 + capture.samples / 5000)) * 0.6)}px`; });
      }
    };
    $('mic-orbit').classList.add('recording'); $('record-indicator').textContent = '正在录音';
    $('record-hint').textContent = session.part === 2 ? '2 分钟' : '录音中';
    $('playback').pause(); $('playback-controls').hidden = true; $('download-audio').hidden = true;
    capture.timer = setInterval(updateTimer, 100); updateTimer(); message('录音中');
  } catch (e) {
    await releaseMic(run); capture?.resolve();
    if (currentRun(run)) { recording = false; finishing = false; if (!run.endRequested && e.name !== 'AbortError') message(e.name === 'NotAllowedError' ? '麦克风权限未开启，请允许权限后再录音。' : `录音未能开始：${e.message}`, true); }
  } finally {
    if (currentRun(run)) { preparing = false; refreshControls(); }
  }
}
function updateTimer() {
  const capture = practiceRun?.capture;
  if (!recording || !capture) return;
  const elapsed = Math.max(capture.samples / capture.context.sampleRate, (performance.now() - capture.started) / 1000);
  const seconds = Math.max(0, session.part === 2 ? Math.ceil(120 - elapsed) : Math.floor(elapsed));
  $('timer').textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  if (elapsed >= (session.part === 2 ? 120 : 600)) requestStop('limit');
}
function requestStop(reason = 'manual', run = practiceRun) {
  const capture = run?.capture;
  if (!capture?.ready || capture.stopping) return;
  capture.stopping = reason;
  if (currentRun(run)) { finishing = true; refreshControls(); }
  capture.node.port.postMessage('stop');
  // A suspended worklet may never acknowledge stop. Keep the frames already received.
  capture.stopTimer = setTimeout(() => void finishRecording(reason, run, capture), 1000);
}
function stopPracticeAudio() {
  const reading = speaking;
  if (!reading && !recording) return;
  ++questionToken; ++speechToken;
  if (reading) { examiner.cancel(); speaking = false; }
  if (recording) requestStop();
  else if (reading) { $('record-indicator').textContent = '等待回答'; message('已停止朗读'); }
  refreshControls();
}
async function finishRecording(reason, run, capture) {
  if (capture.processing) return;
  capture.processing = true; clearInterval(capture.timer); clearTimeout(capture.stopTimer);
  if (currentRun(run)) { recording = false; finishing = true; $('mic-orbit').classList.remove('recording'); $('record-indicator').textContent = '录音完成'; }
  const limited = reason === 'limit' || capture.stopping === 'limit';
  const rate = capture.context.sampleRate;
  const buffer = encodeWav(capture.chunks, rate, run.session.part === 2 ? 120 : 600);
  const duration = (buffer.byteLength - 44) / 2 / rate;
  const blob = new Blob([buffer], { type: 'audio/wav' });
  try {
    await releaseMic(run);
    if (duration < 0.25) {
      if (currentRun(run)) {
        $('playback-controls').hidden = !run.draft;
        $('download-audio').hidden = !run.draft;
        message(run.draft ? '录音过短，已保留上一次录音。' : '录音过短，请重试。', true);
      }
      return;
    }
    run.draft = run.latestAudio = { audio: toBase64(buffer), question_id: capture.question.id };
    if (currentRun(run)) {
      if (playbackUrl) URL.revokeObjectURL(playbackUrl);
      playbackUrl = URL.createObjectURL(blob);
      $('playback').src = playbackUrl; $('playback-controls').hidden = false;
      $('download-audio').href = playbackUrl; $('download-audio').hidden = false; latestAudio = run.latestAudio;
      if (limited && session.part === 2) { $('timer').textContent = '00:00'; $('record-hint').textContent = '时间已到，录音已停止。'; message('时间已到，录音已保存。'); }
      else $('record-hint').textContent = `已录制 ${duration.toFixed(1)} 秒`;
    }
    await savePracticeRecording(blob, duration, run.session, capture.question);
    if (currentRun(run) && !run.endRequested && !limited) message('录音已保存');
  } finally {
    capture.resolve();
    if (currentRun(run)) { finishing = false; refreshControls(); }
  }
}
function storageError(text) { $('storage-status').textContent = text; $('storage-status').hidden = false; }
async function saveRecording(sessionId, clipId, blob, metadata) {
  try { await recordings.save(sessionId, clipId, blob, metadata); return true; }
  catch { storageError('录音保存失败，请下载备份。'); return false; }
}
async function savePracticeRecording(blob, duration, reference = session, question = reference.question) {
  const stored = await saveRecording(reference.id, question.id, blob, { question, part: reference.part, duration });
  if (stored) saveHistory({ ...reference, state: 'recorded', report: null, answers: [...(reference.answers || []), { id: 'local-' + question.id, question, part: reference.part, duration, transcript: '' }] });
}
async function submitAnswer(body, run = practiceRun) {
  if (!run?.session || run.submitting) return;
  run.submitting = true;
  if (currentRun(run)) {
    busy = true; refreshControls();
    if ($('record-hint').textContent !== '时间已到，录音已停止。') message(run.endRequested ? '正在结束练习并生成本轮反馈…' : run.session.part === 2 ? '正在保留 Part 2 回答…' : run.session.part === 3 ? '正在保留本题回答…' : config.scoring_enabled ? '评分中…' : '正在保存本轮回答…');
  }
  let mayContinue = false;
  try {
    const next = await practiceRequest(run, `/api/sessions/${run.session.id}/answer`, { question_id: run.session.question.id, ...body, end_session: run.endRequested, allow_part3: run.endRequested && run.session.part === 2, manual_next: !run.endRequested });
    receiveSession(run, next); run.latestAudio = null; run.draft = null;
    if (!currentRun(run)) return;
    latestAudio = null; $('playback-controls').hidden = next.state !== 'complete';
    if (run.endRequested && next.state !== 'complete') return;
    if (session.state === 'complete') {
      message(session.report?.status === 'input_error' ? session.report.limitations.join(' ') : (session.warnings || []).join(' ') || (config.scoring_enabled ? '已完成' : '待评分'), session.report?.status === 'input_error');
    } else if (session.state === 'awaiting_part3_choice') {
      message(next.warnings.slice(-1).join(' ') || '');
      $('part3-choice').scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else if (session.state === 'awaiting_end') { message('本话题已答完，可以评分。'); }
    else { message(next.warnings.slice(-1).join(' ') || ''); mayContinue = true; }
  } catch (e) {
    if (!currentRun(run)) return;
    // Fetch state before retrying: an interrupted request may already have accepted the answer.
    try {
      const next = await api(`/api/sessions/${run.session.id}`);
      if (!currentRun(run)) return;
      const accepted = next.state !== 'awaiting_answer' || next.question.id !== body.question_id;
      renderSession(next);
      if (accepted) { latestAudio = null; run.draft = null; run.latestAudio = null; }
    } catch {}
    message(e.message + (latestAudio ? ' 本段录音仍可下载，点击下方重试提交。' : ''), true);
    if (latestAudio) addRetrySubmission();
  } finally { run.submitting = false; if (currentRun(run)) { busy = !!run.ending; refreshControls(); } }
  if (mayContinue && currentRun(run) && !run.endRequested) await presentQuestion(run);
}
function addRetrySubmission() {
  const button = document.createElement('button'); button.className = 'secondary'; button.textContent = '重试提交本段录音';
  button.onclick = () => { button.remove(); if (latestAudio) void submitAnswer(latestAudio); };
  $('status-message').append(document.createTextNode(' '), button);
}
async function endSession() {
  const run = practiceRun;
  if (!run?.session || run.endRequested) return;
  run.endRequested = true;
  ++questionToken; examiner.cancel(); speaking = false;
  busy = true; refreshControls(); message('正在结束练习并生成本轮反馈…');
  await finishPracticeRun(run);
}
function finishPracticeRun(run) {
  if (run.ending) return run.ending;
  run.endRequested = true;
  beginPracticeAssessment(run);
  run.ending = (async () => {
    try {
      const capture = run.capture;
      if (capture?.ready) requestStop('end', run);
      else await releaseMic(run);
      await run.captureTask;
      await run.pending.catch(() => {});
      if (run.draft && run.session?.state === 'awaiting_answer') await submitAnswer(run.draft, run);
      if (run.session && run.session.state !== 'complete') receiveSession(run, await practiceRequest(run, `/api/sessions/${run.session.id}/end`, {}));
      if (currentRun(run)) message(run.session.report?.status === 'input_error' ? assessmentError(run.session.report) : config.scoring_enabled ? '评分已完成' : '回答已保存，待连接评分模型。', run.session.report?.status === 'input_error');
    } catch (error) {
      if (currentRun(run)) { run.endRequested = false; message(error.message, true); }
    } finally {
      run.ending = null;
      finishPracticeAssessment(run);
      if (currentRun(run)) { busy = false; recording = false; preparing = false; finishing = false; refreshControls(); }
    }
  })();
  return run.ending;
}
async function nextPracticeQuestion() {
  if (!config || !session || busy || finishing || preparing) return;
  let run = practiceRun;
  if (!currentRun(run)) { run = makePracticeRun(); run.session = session; practiceRun = run; }
  busy = true;
  ++questionToken; ++speechToken; ++previewToken; examiner.cancel(); speaking = false; previewing = false;
  $('playback').pause(); refreshControls(); message('正在准备下一题…');
  let mayContinue = false;
  try {
    if (recording) requestStop('next', run);
    await run.captureTask;
    if (!currentRun(run)) return;
    run.nextPending ||= {
      question_id: run.session.question.id,
      request_id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`,
      ...(run.session.state === 'awaiting_answer' ? run.draft || {} : {}),
    };
    const previousId = run.session.id;
    const next = await practiceRequest(run, `/api/sessions/${previousId}/next`, run.nextPending);
    run.session = next; run.nextPending = null; run.draft = null; run.latestAudio = null; run.endRequested = false;
    if (!currentRun(run)) {
      if (next.answers?.length) saveHistory(next);
      // Keep an interrupted practice in sync without replacing a newer round.
      if (!practiceRun && session?.id === previousId) renderSession({ ...next, state: 'complete', report: null, can_continue_part3: false });
      return;
    }
    latestAudio = null; $('playback-controls').hidden = true;
    renderSession(next); message(''); mayContinue = true;
  } catch (error) {
    if (currentRun(run)) {
      if (error.status >= 400 && error.status < 500 && ![408, 409, 429].includes(error.status)) run.nextPending = null;
      message(`${error.message} ${run.nextPending ? '请点击“重试换题”，已录制的回答会保留。' : '可以重新录音或选择其他 Part。'}`, true);
    }
  } finally {
    if (currentRun(run)) { busy = false; refreshControls(); }
  }
  if (mayContinue && currentRun(run)) await presentQuestion(run);
}
async function cancelPracticeRun(run) {
  const capture = run.capture;
  if (capture?.ready) requestStop('cancel', run); else await releaseMic(run);
  await run.captureTask;
  await run.pending.catch(() => {});
  if (run.session && !['complete', 'cancelled'].includes(run.session.state)) {
    try { await practiceRequest(run, `/api/sessions/${run.session.id}/cancel`, {}); } catch {}
  }
}
function stopCurrentFlow() {
  const run = practiceRun;
  ++questionToken; ++previewToken; examiner.cancel(); speaking = false; previewing = false;
  $('playback').pause(); $('mock-playback').pause();
  if (run && (busy || preparing || recording || run.session?.state !== 'complete')) {
    const scoring = run.endRequested || !!run.ending || practiceReportOwner === run;
    run.detached = true;
    practiceRun = null;
    if (session) session = { ...session, state: 'complete' };
    busy = false; recording = false; preparing = false; finishing = false; latestAudio = null;
    $('mic-orbit').classList.remove('recording'); $('record-indicator').textContent = '本轮已停止';
    $('record-hint').textContent = ''; $('part3-choice').hidden = true; message('');
    if (!scoring) void cancelPracticeRun(run);
  }
  if (mock && (mockActive || mock.busy || mock.capture || mock.session?.phase === 'closing')) void mock.leave();
  refreshControls();
}

function reportTitle(title, preview = false) {
  return `<div class="report-title-row"><h2>${escape(title)}</h2>${preview ? '<span class="preview-state">待评分</span>' : ''}<span class="assessment-status" role="status" aria-live="polite" hidden><i class="assessment-spinner" aria-hidden="true"></i><span>评分中</span></span></div>`;
}
function assessmentNote(containerId) {
  if (!['report-section', 'mock-report-section'].includes(containerId)) return '';
  return '<p class="assessment-note">评分由 AI 参考<a href="https://ielts.org/cdn/ielts-guides/ielts-speaking-band-descriptors.pdf" target="_blank" rel="noopener noreferrer">雅思官方口语评分标准</a>自动生成，可能较实考偏严，仅供练习参考。</p>';
}
function setReportLoading(containerId, pending) {
  const section = $(containerId);
  const wasPending = section.classList.contains('is-grading');
  section.classList.toggle('is-grading', pending);
  section.setAttribute('aria-busy', String(pending));
  const status = section.querySelector('.assessment-status'), placeholder = section.querySelector('.preview-state');
  if (status) status.hidden = !pending;
  if (placeholder) placeholder.hidden = pending;
  const visible = containerId === 'report-section' && view === 'practice' || containerId === 'mock-report-section' && view === 'mock';
  if (pending && !wasPending && visible) section.scrollIntoView({ behavior: globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'instant' : 'smooth', block: 'start' });
}
function beginPracticeAssessment(run) {
  practiceReportOwner = run;
  setReportLoading('report-section', true);
}
function finishPracticeAssessment(run) {
  if (practiceReportOwner !== run) return;
  if (run.session?.report && session?.id === run.session.id && (!practiceRun || practiceRun === run)) {
    practiceRun = run; run.detached = false;
    renderSession(run.session);
  } else {
    practiceReportOwner = null;
    setReportLoading('report-section', false);
    const label = $('report-section').querySelector('.preview-state');
    if (label) label.textContent = '评分未完成';
  }
}
function setReportContent(section, html) {
  const related = section.id === 'report-section' ? $('part2-report-section') : null;
  const continuation = section.id === 'report-section' ? $('part3-choice') : null;
  const historical = section.id === 'history-report-section' ? ['history-recordings', 'history-answers', 'history-part2-report-section'].map($) : null;
  section.innerHTML = html;
  if (section.id === 'report-section') practiceReportOwner = null;
  setReportLoading(section.id, false);
  if (related) section.querySelector('.report-scroll').append(related);
  if (continuation) section.querySelector('.report-scroll').prepend(continuation);
  if (historical) { const content = section.querySelector('.report-scroll'); content.prepend(historical[0], historical[1]); content.append(historical[2]); }
}
function renderReportPlaceholder(containerId = 'report-section') {
  const section = $(containerId); section.hidden = false; section.classList.add('report-placeholder');
  const prompts = {
    FC: '先开口，让你的想法排队出场。',
    LR: '不用每个词都惊艳，表达清楚就很酷。',
    GRA: '长句短句，都来露一手。',
    P: '麦克风就位，轮到你的英语出场。',
  };
  setReportContent(section, `<div class="report-header preview-report-header"><div>${reportTitle('评分反馈', true)}</div><div class="preview-total"><strong>—</strong><span>总分</span></div></div><div class="report-scroll" tabindex="0" role="region" aria-label="评分详情">${assessmentNote(containerId)}<div class="score-grid">${Object.entries(names).map(([key, name]) => `<article class="score-card preview-score-card"><header class="criterion-header"><h3><span class="criterion-code">${key}</span>${name}</h3><strong aria-label="未评分">—</strong></header><div class="criterion-body"><p class="preview-copy">${escape(prompts[key])}</p></div></article>`).join('')}</div><div class="preview-feedback-grid"><section class="preview-feedback"><h3>改进建议</h3><p class="preview-copy">先说一轮，再解锁你的进步彩蛋。</p></section><section class="preview-feedback"><h3>语法与发音</h3><p class="preview-copy">小失误没关系，抓到一个就进步一点。</p></section></div></div>`);
}
function assessmentError(report) {
  const reason = report.limitations?.[0] || '评分接口未返回结果。';
  return reason === '无法连接音频接口，请检查网络后重新评估。' ? '音频评分请求未成功返回，可能是超时或连接中断。' : reason;
}
function renderReport(report, reference, containerId = 'report-section', prefix = '') {
  if (reference.part === 1 && reference.mode !== 'mock') {
    const count = reference.answers?.length || report.transcripts?.length;
    reference = { ...reference, topic: { ...reference.topic, title: count ? `本轮 ${count} 题综合反馈` : '本轮综合反馈' } };
  }
  const overall = report.overall || {};
  const expanded = containerId.startsWith('history-') ? '' : ' open';
  const section = $(containerId); section.hidden = false; section.classList.remove('report-placeholder');
  setReportContent(section, `<div class="report-header"><div>${reportTitle(reference.state === 'paused' ? '阶段评分' : '评分反馈')}<p>${reference.mode === 'mock' ? `${reference.state === 'complete' ? '完整模拟' : '暂停阶段'} · 已覆盖 ${escape(report.covered_parts?.map(p => `Part ${p}`).join('、') || '尚无答题样本')}` : `Part ${reference.part}`} · ${escape(reference.mode === 'mock' ? '本轮综合反馈' : reference.topic?.title || '未记录话题')}</p></div><div class="overall-score"><span class="overall-number">${overall.display_band ?? '—'}</span><small>${overall.display_band == null ? '未评分' : '总分'}</small></div></div><div class="report-scroll" tabindex="0" role="region" aria-label="评分详情">${assessmentNote(containerId)}${report.status === 'input_error' ? `<div class="assessment-error" role="alert"><strong>评分未完成</strong><p>${escape(assessmentError(report))}</p><p>原回答已保留，可重新评估。</p></div>` : ''}<div class="score-grid">${Object.entries(names).map(([key, name]) => {
    const c = report.criteria?.[key] || {};
    return `<article class="score-card"><header class="criterion-header"><h3><span class="criterion-code">${key}</span>${name}</h3><strong aria-label="${name}分数">${c.band ?? '—'}</strong></header><div class="criterion-body" tabindex="0" role="region" aria-label="${name}详情">${c.rationale && report.status !== 'unconfigured' ? `<p>${escape(c.rationale)}</p>` : ''}${c.evidence?.length ? `<details open><summary>评分依据</summary>${c.evidence.map(e => `${e.quote ? `<blockquote>${escape(e.quote)}</blockquote>` : ''}<p>${escape(e.observation)}</p><p>${escape(e.impact)}</p>`).join('')}</details>` : ''}${c.limitations?.length ? `<details open><summary>改进空间</summary><ul>${c.limitations.map(l => `<li>${escape(l)}</li>`).join('')}</ul></details>` : ''}</div></article>`;
  }).join('')}</div>${report.priority_feedback?.length ? `<div class="feedback-wrap"><h3>改进建议</h3>${report.priority_feedback.map((f, i) => `<article class="feedback-row"><span>${i + 1}</span><div><h4>${escape(names[f.criterion])} · ${escape(f.issue)}</h4>${f.original ? `<p class="original">你的原话：${escape(f.original)}</p>` : ''}${f.suggested_revision ? `<p class="revision">练习示例：${escape(f.suggested_revision)}</p>` : ''}<p>针对性练习：${escape(f.practice)}</p></div></article>`).join('')}</div>` : ''}${report.transcripts?.length ? `<details class="feedback-wrap"${expanded}><summary>回答转写</summary>${report.transcripts.map((t, i) => `<div class="transcript-row"><strong>回答 ${i + 1}</strong>${escape(t.text)}</div>`).join('')}</details>` : ''}<div class="report-actions">${reference.id === session?.id ? `<button class="secondary" id="${prefix}retry-assessment">重新评估本轮回答</button>` : ''}<button class="secondary" id="${prefix}export-report">导出评分报告</button></div></div>`);
  $(prefix + 'export-report').onclick = () => {
    const blob = new Blob([JSON.stringify({ topic: reference.topic, mode: reference.mode || 'practice', part: reference.part, report }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = reference.mode === 'mock' ? 'speaking-mock-report.json' : `speaking-part${reference.part}-report.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  if ($(prefix + 'retry-assessment')) $(prefix + 'retry-assessment').onclick = retryAssessment;
}
async function retryAssessment() {
  if (busy) return;
  if (!config.scoring_enabled) { openSettings(); message('配置模型后可重新评估本轮录音。'); return; }
  const run = practiceRun;
  if (!run?.session) return;
  busy = true; refreshControls(); $('retry-assessment').disabled = true; message('正在重新分析本轮原始回答…');
  beginPracticeAssessment(run);
  try { receiveSession(run, await practiceRequest(run, `/api/sessions/${session.id}/retry`, {})); if (currentRun(run)) message('重新评估完成。'); }
  catch (e) { if (currentRun(run)) message(e.message, true); }
  finally { finishPracticeAssessment(run); if (currentRun(run)) { busy = false; refreshControls(); if ($('retry-assessment')) $('retry-assessment').disabled = false; } }
}
async function continuePart3() {
  if (busy) return;
  busy = true; refreshControls(); $('continue-part3').disabled = true;
  message('正在进入 Part 3…');
  let created = false;
  const run = practiceRun;
  try {
    const next = await practiceRequest(run, `/api/sessions/${session.id}/part3`, {});
    if (next.part2_result?.report) saveHistory(next.part2_result);
    run.endRequested = false; run.draft = null; run.latestAudio = null; latestAudio = null;
    $('playback-controls').hidden = true;
    run.session = next;
    if (!currentRun(run)) return;
    renderSession(next); message(''); created = true;
  }
  catch (e) { if (currentRun(run)) message(e.message, true); }
  finally { if (currentRun(run)) { busy = false; refreshControls(); if ($('continue-part3')) $('continue-part3').disabled = false; } }
  if (created && currentRun(run)) await presentQuestion(run);
}
function saveHistory(next) {
  const previous = history;
  const old = history.find(item => item.id === next.id);
  const answers = (next.report?.session_history || next.answers || []).map(answer => ({
    id: answer.id, part: answer.part || next.part, question: answer.question, duration: answer.duration,
    transcript: next.report?.transcripts?.find(t => t.answer_id === answer.id)?.text || answer.transcript || '', partial: !!answer.partial,
  }));
  if (!answers.length && !next.report?.transcripts?.some(t => t.text) && !(next.mode === 'mock' && next.report)) return;
  const topic = next.part === 1 && next.selection === 'random' ? { ...next.topic, title: '随机题目' } : next.topic;
  const item = { id: next.id, mode: next.mode, state: next.state, part: next.part, topic, answers, report: next.report, part2_result: next.part2_result, date: old?.date || new Date().toISOString() };
  history = [item, ...history.filter(h => h.id !== item.id)].slice(0, account ? Infinity : 20);
  try { if (account) account.saveRecord(item); else localStorage.setItem('speakwell-history', JSON.stringify(history)); }
  catch { storageError('练习记录保存失败，请导出备份。'); return; }
  const retained = new Set(history.flatMap(item => [item.id, item.part2_result?.id].filter(Boolean)));
  const removed = previous.filter(item => !retained.has(item.id)).map(item => item.id);
  if (removed.length) void recordings.removeSessions(removed).catch(() => storageError('旧录音清理失败。'));
}
function showHistory() {
  return showView('history');
}
function renderHistory() {
  const list = $('history-list'); list.replaceChildren();
  $('history-count').textContent = `${history.length} 条`;
  $('history-empty').hidden = history.length > 0;
  list.hidden = history.length === 0;
  $('clear-history').disabled = history.length === 0;
  $('history-detail').hidden = history.length === 0;
  if (!history.some(item => item.id === historySelectionId)) historySelectionId = history[0]?.id || null;
  history.forEach(item => {
    const button = document.createElement('button'); button.className = 'history-card';
    button.type = 'button'; button.dataset.recordId = item.id; button.setAttribute('role', 'option');
    button.innerHTML = `<span><strong>${item.mode === 'mock' ? '模拟实战' : `Part ${escape(item.part)}`} · ${escape(historyTopic(item))}</strong><small>${escape(historyDate(item.date))}</small></span><b>${escape(item.report?.overall?.display_band ?? '—')}<small>得分</small></b>`;
    button.onclick = () => selectHistoryItem(item.id);
    button.onkeydown = event => {
      const index = history.findIndex(record => record.id === item.id);
      const target = { ArrowDown: Math.min(index + 1, history.length - 1), ArrowUp: Math.max(index - 1, 0), Home: 0, End: history.length - 1 }[event.key];
      if (target === undefined) return;
      event.preventDefault(); selectHistoryItem(history[target].id);
      const next = list.querySelectorAll('.history-card')[target]; next.focus(); next.scrollIntoView({ block: 'nearest' });
    };
    list.append(button);
  });
  if (historySelectionId) selectHistoryItem(historySelectionId);
  else { $('history-answers').replaceChildren(); $('history-report-section').hidden = true; $('history-part2-report-section').hidden = true; }
}
function historyDate(date) { const parsed = new Date(date); return Number.isNaN(parsed.getTime()) ? '日期未记录' : parsed.toLocaleString('zh-CN'); }
function historyTopic(item) { return item.part === 1 && ['连续练习', 'Part 1 连续练习'].includes(item.topic?.title) ? '随机题目' : item.topic?.title || '练习'; }
function selectHistoryItem(id) {
  const item = history.find(record => record.id === id); if (!item) return;
  historySelectionId = id;
  $('history-list').querySelectorAll('.history-card').forEach(button => {
    const selected = button.dataset.recordId === id; button.classList.toggle('selected', selected);
    button.setAttribute('aria-selected', String(selected)); button.tabIndex = selected ? 0 : -1;
  });
  $('history-detail').hidden = false;
  renderHistoryAnswers(item);
  historyMediaPromise = renderHistoryRecordings(item);
  if (item.report) renderReport(item.report, { ...item, id: 'history-' + item.id }, 'history-report-section', 'history-');
  else { renderReportPlaceholder('history-report-section'); }
  $('history-part2-report-section').hidden = !item.part2_result?.report;
  if (item.part2_result?.report) renderReport(item.part2_result.report, { ...item.part2_result, id: 'history-part2-' + item.part2_result.id }, 'history-part2-report-section', 'history-part2-');
}
function renderHistoryAnswers(item, clips = []) {
  const answers = item.answers?.length ? item.answers : item.report?.session_history || [];
  const transcripts = item.report?.transcripts || [];
  const samples = answers.length ? answers.map(answer => ({ ...answer, transcript: transcripts.find(t => t.answer_id === answer.id)?.text || answer.transcript || '' })) : clips.some(clip => clip.question) ? clips.filter(clip => clip.question) : transcripts.length ? transcripts.map(t => ({ transcript: t.text })) : item.question ? [{question:item.question,part:item.part,unanswered:true}] : [];
  $('history-answers').hidden = !samples.length;
  $('history-answers').innerHTML = samples.length ? `<h2>题目与回答</h2>${samples.map((answer, index) => {
    const question = typeof answer.question === 'string' ? answer.question : answer.question?.text;
    return `<article class="history-answer"><div class="history-answer-label">${answer.unanswered ? "题目" : "回答"} ${index + 1}${answer.part ? ` · Part ${escape(answer.part)}` : ''}${answer.partial ? ' · 片段' : ''}${typeof answer.duration === 'number' ? ` · ${escape(answer.duration.toFixed(1))} 秒` : ''}</div>${question ? `<h3>${escape(question)}</h3>` : ''}${answer.question?.cue_points?.length ? `<ul>${answer.question.cue_points.map(point => `<li>${escape(point)}</li>`).join('')}</ul>` : ''}${answer.transcript ? `<p class="history-answer-text">${escape(answer.transcript)}</p>` : ''}</article>`;
  }).join('')}` : '';
}
function releaseHistoryAudio() {
  historyMediaToken++;
  historyAudioElements.forEach(audio => audio.pause()); historyAudioElements = [];
  historyMediaUrls.forEach(url => URL.revokeObjectURL(url)); historyMediaUrls = [];
  $('history-recordings').replaceChildren(); $('history-recordings').hidden = true;
}
async function renderHistoryRecordings(item) {
  releaseHistoryAudio(); const token = historyMediaToken;
  try {
    const own = await recordings.forSession(item.id);
    const related = item.part2_result?.id ? await recordings.forSession(item.part2_result.id) : [];
    if (token !== historyMediaToken || view !== 'history') return;
    const clips = [...related, ...own]; if (!clips.length) return;
    const section = $('history-recordings'); section.hidden = false;
    const heading = document.createElement('h2'); heading.textContent = '练习录音'; section.append(heading);
    clips.forEach((clip, index) => {
      const row = document.createElement('div'); row.className = 'history-recording';
      const label = document.createElement('strong'); label.textContent = clip.clipId === 'full' ? '整场录音' : `Part ${clip.part || item.part} · 回答 ${index + 1}`;
      const url = URL.createObjectURL(clip.blob); historyMediaUrls.push(url);
      const audio = document.createElement('audio'); audio.controls = false; audio.hidden = true; audio.preload = 'none'; audio.src = url; historyAudioElements.push(audio);
      const player = document.createElement('div'); player.className = 'audio-player';
      const toggle = document.createElement('button'); toggle.className = 'audio-toggle'; toggle.textContent = '▶'; toggle.setAttribute('aria-label', '播放练习录音');
      const seek = document.createElement('input'); seek.type = 'range'; seek.min = '0'; seek.max = '100'; seek.step = '.1'; seek.value = '0'; seek.setAttribute('aria-label', '练习录音播放进度');
      const time = document.createElement('span'); time.textContent = '00:00';
      player.append(toggle, seek, time); bindPlayback(audio, toggle, seek, time);
      const download = document.createElement('a'); download.href = url; download.download = `ielts-${clip.clipId === 'full' ? 'mock' : `answer-${index + 1}`}.wav`; download.textContent = '下载录音'; download.className = 'text-button';
      row.append(label, audio, player, download); section.append(row);
    });
    if (!item.answers?.length) renderHistoryAnswers(item, own);
  } catch { if (token === historyMediaToken) storageError('无法读取录音。'); }
}
function updateConfig(next) {
  config = next;
  $('p1-count').textContent = next.bank.part1_topics; $('p2-count').textContent = next.bank.part2_topics; $('p3-count').textContent = next.bank.part3_questions ?? 435; refreshControls();
  mock?.controls();
}
function setSettingsMode(mode) {
  settingsTestToken++;
  settingsMode = mode;
  for (const source of ['default', 'custom']) { $('model-' + source).classList.toggle('selected', source === mode); $('model-' + source).setAttribute('aria-pressed', String(source === mode)); }
  $('model-custom-fields').hidden = mode !== 'custom'; $('model-custom-fields').disabled = mode !== 'custom';
  $('model-default-summary').hidden = mode !== 'default';
  $('disconnect-model').hidden = !config?.custom_configured;
  $('model-default-summary').textContent = config?.default_model?.enabled ? config.default_model.model : '网站默认模型尚未配置';
  $('api-key').required = mode === 'custom' && !config?.custom_configured;
  $('api-key').placeholder = '输入自己的 API Key';
  $('api-key').title = config?.custom_configured ? '留空保留自己的已保存密钥' : '';
  $('settings-status').textContent = '';
}
function modelSettingsPayload() {
  const key = $('api-key').value.trim();
  return settingsMode === 'default' ? { model_source: 'default' } : { model_source: 'custom', ...(key ? { api_key: key } : {}), base_url: $('api-base-url').value.trim(), model: $('audio-model').value.trim() };
}
function openSettings() {
  stopCurrentFlow();
  $('api-key').value = '';
  $('api-base-url').value = config?.model_source === 'custom' ? config.base_url || '' : '';
  $('audio-model').value = config?.model_source === 'custom' ? config.model || '' : '';
  setSettingsMode(config?.model_source || 'default'); $('settings-dialog').showModal();
}
async function saveSettings(event) {
  event.preventDefault();
  try { updateConfig(await api('/api/config', modelSettingsPayload())); $('api-key').value = ''; $('settings-dialog').close(); message('设置已保存。'); }
  catch (e) { $('settings-status').textContent = e.message; }
}
async function testModel() {
  if ($('settings-form').reportValidity?.() === false) return;
  const token = ++settingsTestToken, payload = modelSettingsPayload();
  $('test-model').disabled = true; $('settings-status').textContent = '正在测试连接…';
  try { await api('/api/config/test', payload); if (token === settingsTestToken && JSON.stringify(payload) === JSON.stringify(modelSettingsPayload())) $('settings-status').textContent = '模型连接成功'; }
  catch (e) { if (token === settingsTestToken) $('settings-status').textContent = e.message; }
  finally { $('test-model').disabled = false; }
}
async function openBank() {
  showView('bank');
  await loadBank();
}
let bankLoad = null;
function loadBank() {
  if (bank) { renderBank(); return Promise.resolve(); }
  if (bankLoad) return bankLoad;
  $('bank-status').textContent = '正在加载题库…';
  bankLoad = (async () => {
    try { bank = await api('/api/topics'); renderBank(); $('bank-status').textContent = ''; }
    catch (e) { $('bank-status').textContent = e.message; }
    finally { bankLoad = null; }
  })();
  return bankLoad;
}
function bankTopicLabels(topic) {
  const title = String(topic.title || ''), chinese = title.search(/[\u3400-\u9fff]/);
  if (chinese < 0) return { primary: title, english: '' };
  const english = (chinese > 0 ? title.slice(0, chinese) : String(topic.prompt || '').replace(/^Describe\s+/i, '')).trim().replace(/[.。]+$/, '');
  return { primary: title.slice(chinese).trim(), english: english.replace(/^[a-z]/, first => first.toUpperCase()) };
}
function bankSearchText(value) {
  return String(value).normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
function bankSearchAliases(text) {
  const groups = [
    [/\bphoto\w*\b|\bcameras?\b|拍照|照相|摄影|照片/u, '拍照 照相 摄影 照片'],
    [/\bteachers?\b|教师|老师/u, '老师 教师'],
    [/\bbooks?\b|书籍|图书|读书/u, '书 书籍 图书 读书 阅读'],
    [/\btravel\w*\b|\btrips?\b|旅行|旅游/u, '旅行 旅游 旅程'],
    [/\bsmartphones?\b|mobile phone|手机|电话/u, '手机 电话'],
    [/\bsports?\b|体育|运动/u, '体育 运动'],
    [/\bfriends?\b|朋友|友谊/u, '朋友 好友 友谊'],
    [/\blaws?\b|法律|法规/u, '法律 法规'],
    [/\bcomputers?\b|电脑|计算机/u, '电脑 计算机'],
  ];
  return text + ' ' + groups.filter(([pattern]) => pattern.test(text)).map(([, aliases]) => aliases).join(' ');
}
function renderBank() {
  const terms = bankSearchText($('bank-search').value).split(/\s+/).filter(Boolean);
  const topics = bank[bankPart === 1 ? 'part1' : 'part2'].filter(t => {
    const labels = bankTopicLabels(t);
    const text = bankSearchAliases(bankSearchText(JSON.stringify([t.title, labels.english, t.prompt, bankPart === 1 ? t.questions : bankPart === 2 ? t.cue_points : t.part3])));
    return terms.every(term => text.includes(term));
  });
  [1, 2, 3].forEach(part => { $('bank-p' + part).classList.toggle('selected', bankPart === part); $('bank-p' + part).setAttribute('aria-pressed', String(bankPart === part)); });
  $('bank-topic-count').textContent = `${topics.length} 个话题`;
  $('bank-list').innerHTML = topics.map(t => {
    const chosen = bankSelection?.part === bankPart && bankSelection.topic_id === t.id;
    const labels = bankTopicLabels(t);
    return `<details class="bank-topic${chosen ? ' selected' : ''}" data-topic-id="${escape(t.id)}"${chosen ? ' open' : ''}><summary><span class="bank-topic-title">${escape(labels.primary)} <span class="badge">${escape(t.status)}</span>${labels.english ? `<span class="bank-topic-en">${escape(labels.english)}</span>` : ''}<small>${bankPart === 2 ? '1 张任务卡' : `${bankPart === 1 ? t.questions.length : t.part3.length} 道问题`}</small></span><span class="bank-choice">${chosen ? '✓ 已选择' : '选择话题'}</span></summary>${bankPart === 2 ? `<p><b>${escape(t.prompt)}</b></p><div class="cue-label">You should say:</div><ul>${t.cue_points.map(p => `<li>${escape(p)}</li>`).join('')}</ul>` : `<ol>${(bankPart === 1 ? t.questions : t.part3).map(q => `<li>${escape(q.text)}</li>`).join('')}</ol>`}</details>`;
  }).join('') || '<p>没有找到匹配的题目。</p>';
  $('bank-list').querySelectorAll('.bank-topic').forEach(details => {
    details.querySelector('summary').onclick = () => {
      bankSelection = { part: bankPart, topic_id: details.dataset.topicId };
      $('bank-status').textContent = '';
      $('bank-list').querySelectorAll('.bank-topic').forEach(item => {
        const chosen = item === details;
        item.classList.toggle('selected', chosen); item.querySelector('.bank-choice').textContent = chosen ? '✓ 已选择' : '选择话题';
        if (!chosen) item.open = false;
      });
      refreshBankSelection();
    };
  });
  refreshBankSelection();
}
function refreshBankSelection() {
  const topic = bankSelection && bank?.[bankSelection.part === 1 ? 'part1' : 'part2'].find(t => t.id === bankSelection.topic_id);
  $('bank-selection-label').textContent = topic ? `已选 Part ${bankSelection.part} 话题` : `Part ${bankPart} · 选择一个话题`;
  $('bank-selected-topic').textContent = topic?.title || '未选择话题';
  $('bank-practice-note').textContent = bankPart === 2 ? '2 分钟' : topic ? `${bankPart === 1 ? topic.questions.length : topic.part3.length} 题` : '';
  $('start-bank-practice').disabled = !topic || !config;
}
function selectBankPart(part) { bankPart = part; bankSelection = null; $('bank-status').textContent = ''; renderBank(); }

document.querySelectorAll('[data-part]').forEach(button => { button.onclick = () => { selectPart(Number(button.dataset.part)); return startPractice(); }; });
$('record-button').onclick = () => void startRecording();
$('stop-recording').onclick = stopPracticeAudio;
$('score-practice').onclick = endSession;
$('next-question').onclick = nextPracticeQuestion;
$('continue-part3').onclick = continuePart3;
$('finish-part2').onclick = () => { if (session?.state === 'complete') $('part3-choice').hidden = true; else void endSession(); };
$('read-question').onclick = () => void presentQuestion();
document.querySelectorAll('[data-voice-profile]').forEach(button => { button.onclick = () => {
  if (button.disabled || button.dataset.voiceProfile === examiner.profile?.id) return;
  if (view === 'mock' && mock?.voiceLocked) return;
  stopVoicePreview();
  if (view === 'mock') {
    examiner.cancel();
  } else {
    stopPracticeAudio();
    $('playback').pause();
  }
  examiner.selectProfile(button.dataset.voiceProfile);
  refreshControls();
}; });
$('preview-voice').onclick = () => void previewVoice();
$('download-audio').onclick = event => { if ($('download-audio').getAttribute('aria-disabled') === 'true') event.preventDefault(); };
$('settings-nav').onclick = openSettings;
$('close-settings').onclick = () => { $('api-key').value = ''; $('settings-dialog').close(); };
$('settings-form').onsubmit = saveSettings;
$('model-default').onclick = () => setSettingsMode('default');
$('model-custom').onclick = () => setSettingsMode('custom');
$('test-model').onclick = testModel;
$('settings-dialog').oncancel = () => { $('api-key').value = ''; };
$('disconnect-model').onclick = async () => { try { updateConfig(await api('/api/config', { model_source: 'default' })); $('api-key').value = ''; $('settings-dialog').close(); message('已恢复网站默认模型。'); } catch (e) { $('settings-status').textContent = e.message; } };
$('bank-nav').onclick = openBank;
$('bank-search').oninput = () => { if (bank) renderBank(); };
$('bank-p1').onclick = () => selectBankPart(1); $('bank-p2').onclick = () => selectBankPart(2); $('bank-p3').onclick = () => selectBankPart(3);
$('start-bank-practice').onclick = () => { if (bankSelection) void startPractice({ ...bankSelection }); };
$('history-nav').onclick = showHistory;
$('clear-history').onclick = async () => {
  try { await recordings.clear(); if (!account) localStorage.removeItem('speakwell-history'); }
  catch { storageError('未能清空记录，请重试。'); return; }
  releaseHistoryAudio(); history = []; historySelectionId = null; renderHistory();
};
$('history-start-practice').onclick = () => showView('practice');
$('account-logout').onclick = async () => {
  if (!account) return;
  const capture = practiceRun?.captureTask;
  const hadMock = !!mock?.capture;
  $('account-logout').disabled = true;
  try {
    stopCurrentFlow(); releaseHistoryAudio();
    await capture;
    if (hadMock) { await mock.closeCapture(); if(mock.session) await mock.download(); }
    await account.logout();
  } catch(error) { storageError('退出前保存未完成：'+error.message); $('account-logout').disabled=false; }
};
$('import-local-history').onclick = async () => {
  if (!account) return;
  $('import-local-history').disabled=true;
  try {await account.importLocal();}
  catch(error){storageError('导入未完成：'+error.message);$('import-local-history').disabled=false;}
};
function showView(next, { force = false, navigate = true } = {}) {
  if (!['practice', 'mock', 'history', 'bank'].includes(next)) next = 'practice';
  if (!force && next !== view) stopCurrentFlow();
  if (view === 'history' && next !== 'history') releaseHistoryAudio();
  view = next;
  document.body?.setAttribute('data-view', next);
  const labels = { practice: '口语练习', mock: '模拟实战', history: '练习记录', bank: '本季题库' };
  ['practice', 'mock', 'history', 'bank'].forEach(name => {
    $(name === 'history' ? 'history-section' : name + '-view').hidden = next !== name;
    $(name + '-heading').hidden = next !== name;
    $(name + '-nav').classList.toggle('active', next === name);
    $(name + '-nav').setAttribute('aria-current', next === name ? 'page' : 'false');
  });
  $('voice-settings').hidden = !['practice', 'mock'].includes(next); $('practice-selector').hidden = next !== 'practice';
  $('setup-deck').hidden = !['practice', 'mock'].includes(next); $('setup-deck').classList.toggle('single', next !== 'practice');
  document.title = `Ielts Speak Killer. · ${labels[next]}`;
  if (next === 'history') { historySelectionId = history[0]?.id || null; renderHistory(); }
  if (next === 'mock' && mock && !mock.session) void mock.restore();
  if (next === 'bank') void loadBank();
  if (navigate && window.location.hash !== `#${next}`) window.history.pushState(null, '', `#${next}`);
  refreshVoiceControls(); window.scrollTo({ top: 0, behavior: 'instant' });
  const pendingReport = next === 'practice' ? $('report-section') : next === 'mock' ? $('mock-report-section') : null;
  if (pendingReport?.classList.contains('is-grading')) pendingReport.scrollIntoView({ behavior: 'instant', block: 'start' });
  return true;
}
$('practice-nav').onclick = () => { if (view === 'practice') stopCurrentFlow(); return showView('practice'); };
$('mock-nav').onclick = () => showView('mock');
window.addEventListener('popstate', () => showView(window.location.hash.slice(1), { navigate: false }));
window.addEventListener('hashchange', () => { if (window.location.hash !== `#${view}`) showView(window.location.hash.slice(1), { navigate: false }); });
renderReportPlaceholder(); renderReportPlaceholder('mock-report-section');
mock = new MockExam({ api, accountId: account?.user.id, voice: examiner, questionRate: () => questionPlaybackRate, voicePreviewing: () => previewing, config: () => config, report: renderReport, placeholder: renderReportPlaceholder, loading: setReportLoading, assessmentError, savedMock: () => history.find(item => item.mode === 'mock'), history: saveHistory, recording: (id, blob) => saveRecording(id, 'full', blob, {}), playback: visible => { $('mock-playback-controls').hidden = !visible; }, settings: openSettings, activity: active => { mockActive = active; refreshControls(); } });
for (const id of ['question-rate', 'mock-question-rate']) { $(id).value = String(questionPlaybackRate); $(id).onchange = () => setQuestionPlaybackRate($(id).value); }
function initPlayback(prefix = '') {
  const audio = $(prefix + 'playback'), toggle = $(prefix + 'playback-toggle'), seek = $(prefix + 'playback-seek'), label = $(prefix + 'playback-time');
  bindPlayback(audio, toggle, seek, label);
}
function bindPlayback(audio, toggle, seek, label) {
  const update = () => {
    const seconds = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    if (seek) seek.value = Number.isFinite(audio.duration) && audio.duration > 0 ? String(seconds / audio.duration * 100) : '0';
    if (label) label.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
    toggle.textContent = toggle.dataset.playbackLabel ? (audio.paused ? '▶ 播放录音' : 'Ⅱ 暂停播放') : (audio.paused ? '▶' : 'Ⅱ'); toggle.setAttribute('aria-label', audio.paused ? '播放录音' : '暂停录音播放');
  };
  toggle.onclick = async () => { try { if (audio.paused) await audio.play(); else audio.pause(); } catch { message('录音暂时无法播放，请下载后重试。', true); } };
  if (seek) seek.oninput = () => { if (Number.isFinite(audio.duration)) audio.currentTime = Number(seek.value) / 100 * audio.duration; };
  audio.ontimeupdate = audio.onplay = audio.onpause = audio.onended = update;
  audio.onloadedmetadata = () => { audio.playbackRate = 1; update(); };
  audio.defaultPlaybackRate = audio.playbackRate = 1;
}
initPlayback(); initPlayback('mock-');
if (globalThis.ResizeObserver) initSketch();
for (let i = 0; i < 35; i++) $('waveform').append(document.createElement('i'));
window.addEventListener('beforeunload', () => { examiner.cancel(); practiceRun?.stream?.getTracks().forEach(track => track.stop()); releaseHistoryAudio(); });
document.addEventListener('visibilitychange', () => { if (recording) updateTimer(); });
selectPart(1); refreshControls(); showView(window.location.hash.slice(1), { navigate: false });
try { updateConfig(await api('/api/config')); } catch { message('无法连接本地服务，请启动 server.py 后刷新页面。', true); }
try { examiner.setLocalVoices((await api('/api/voices')).voices || []); } catch { /* Browser voices remain available if local Windows speech is unavailable. */ }
