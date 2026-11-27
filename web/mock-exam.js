import { encodeWav, toBase64 } from './audio.mjs';
import { ExamAudio, ExamCountdown } from './mock-audio.mjs';

const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const time = seconds => { const n = Math.max(0, Math.ceil(seconds)); return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`; };
const phaseNames = { name: '问候 & 姓名', part1: 'Part 1 · 日常对话', part2_prep: 'Part 2 · 一分钟准备', part2: 'Part 2 · 两分钟答题', part3: 'Part 3 · 深入讨论', closing: '实战结束' };

export class MockExam {
  constructor(bridge) {
    this.bridge = bridge; this.session = null; this.busy = false; this.token = 0;
    this.storageKey = 'speakwell-current-mock' + (bridge.accountId ? '-'+bridge.accountId : '');
    this.audio = new ExamAudio(); this.countdown = new ExamCountdown(); this.capture = null;
    this.url = null; this.pending = null; this.stopResolve = null;
    this.suspended = false; this.inFlight = null; this.pauseTask = null;
    this.finishing = false; this.grading = false; this.completionTask = null; this.restoreTask = null;
    this.interval = setInterval(() => this.updateTimer(), 100);
    for (let i = 0; i < 35; i++) $('mock-waveform').append(document.createElement('i'));
    $('start-mock').onclick = () => void this.start();
    $('mock-restart').onclick = () => void this.start(true);
    $('mock-pause').onclick = () => void this.pause();
    $('mock-resume').onclick = () => void this.resume();
    $('mock-answer-done').onclick = () => void this.finishAnswer();
    $('mock-replay').onclick = () => void this.advance();
    window.addEventListener('beforeunload', () => { this.capture?.stream.getTracks().forEach(t => t.stop()); this.cancelSpeech(); });
    document.addEventListener('visibilitychange', () => this.updateTimer());
    this.controls();
  }
  get ending() { return this.finishing || this.grading || this.session?.phase === 'closing'; }
  get active() { return !this.suspended && !this.ending && !!this.session && !['paused', 'complete'].includes(this.session.state); }
  get voiceLocked() { return !this.suspended && !!(this.busy || this.finishing || this.grading || this.completionTask || this.capture || this.session && !['paused', 'complete'].includes(this.session.state)); }
  notice(text, error = false) { $('mock-status').textContent = text; $('mock-status').classList.toggle('error', error); }
  controls() {
    const s = this.session;
    const underway = !!s && s.state !== 'complete';
    $('start-mock').hidden = underway || this.finishing || this.grading; $('start-mock').disabled = this.busy || this.bridge.voicePreviewing?.() || !this.bridge.config();
    $('mock-pause').hidden = !this.active; $('mock-pause').disabled = false;
    $('mock-resume').hidden = s?.state !== 'paused'; $('mock-resume').disabled = this.busy || this.bridge.voicePreviewing?.();
    $('mock-restart').hidden = !underway; $('mock-restart').disabled = this.busy || this.bridge.voicePreviewing?.();
    $('mock-answer-done').hidden = s?.state !== 'listening' || s?.phase === 'part2';
    $('mock-answer-done').disabled = this.busy || !this.capture || !!this.pending;
    $('mock-replay').hidden = s?.state !== 'prompt' || s?.phase === 'closing'; $('mock-replay').disabled = this.busy || this.speaking || !!this.pending;
    $('mock-orbit').classList.toggle('recording', !!this.capture);
    $('mock-live-dot').classList.toggle('live', !!this.capture);
    $('mock-recording-status').textContent = this.grading ? '评分中' : this.finishing ? '实战已结束' : this.capture ? '全程录音中' : s?.state === 'paused' ? '已暂停 · 录音与计时已冻结' : s?.state === 'complete' ? '本轮实战已结束' : '开始后全程持续录音';
    this.bridge.activity(!this.suspended && !this.ending && (this.active || this.busy));
    this.bridge.loading?.('mock-report-section', this.grading || this.finishing || !!this.pauseTask);
    this.updateProgress();
  }
  stageProgress() {
    const steps = ['name', 'part1', 'part2', 'part3', 'closing'];
    const values = Object.fromEntries(steps.map(step => [step, 0]));
    const s = this.session; if (!s) return values;
    const phase = s.state === 'complete' ? 'closing' : s.phase === 'part2_prep' ? 'part2' : s.phase;
    const index = steps.indexOf(phase);
    for (let i = 0; i < index; i++) values[steps[i]] = 1;
    if (phase === 'part1' || phase === 'part3') {
      const total = Number(s.progress?.[phase + '_total']) || 1;
      values[phase] = Math.max(0, Math.min(1, ((Number(s.progress?.current) || 1) - 1) / total));
    } else if (phase === 'part2') {
      const remaining = this.countdown.remaining ?? s.remaining_seconds;
      const elapsed = s.phase === 'part2_prep' ? 60 - (remaining ?? 60) : 60 + (remaining == null ? Number(s.draft_duration) || 0 : 120 - remaining);
      values.part2 = Math.max(0, Math.min(1, elapsed / 180));
    } else if (phase === 'closing') values.closing = s.state === 'complete' && s.report ? 1 : 0;
    return values;
  }
  updateProgress() {
    const progress = this.stageProgress(), s = this.session;
    const phase = s?.state === 'complete' ? 'closing' : s?.phase === 'part2_prep' ? 'part2' : s?.phase;
    document.querySelectorAll('.exam-path li').forEach(li => {
      const step = li.dataset.phase, percent = Math.round((progress[step] || 0) * 1000) / 10;
      li.classList.toggle('current', !!s && step === phase);
      li.classList.toggle('done', percent === 100);
      li.setAttribute('aria-current', s && step === phase ? 'step' : 'false');
      li.setAttribute('aria-label', `${phaseNames[step]} · ${percent}%`);
      if (li.dataset.progress !== String(percent)) { li.style.setProperty?.('--step-progress', percent + '%'); li.dataset.progress = String(percent); }
    });
  }
  render(s) {
    this.session = s; this.countdown.set(s.remaining_seconds);
    try { localStorage.setItem(this.storageKey, s.id); } catch {}
    if (s.state === 'paused' || this.suspended) this.countdown.freeze();
    const q = s.question;
    $('mock-phase-label').textContent = phaseNames[s.phase];
    $('mock-stage-badge').textContent = s.state === 'paused' ? '已暂停' : s.state === 'complete' ? '已完成' : s.state === 'preparing' ? '准备时间' : s.state === 'prompt' ? '考官提问' : '你的回答';
    $('mock-question').classList.remove('empty');
    $('mock-question').innerHTML = `${q ? `<div class="mock-question-progress">${s.phase === 'part1' || s.phase === 'part3' ? `问题 ${s.progress.current} / ${s.phase === 'part1' ? s.progress.part1_total : s.progress.part3_total} · ` : ''}</div>${q.topic ? `<div class="topic-name">${esc(q.topic)}</div>` : ''}<h2 class="question-text">${esc(q.text)}</h2>${q.cue_points ? `<div class="cue-label">You should say:</div><ul class="cue-points">${q.cue_points.map(p => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}<p class="mock-stage-note">${s.phase === 'part2_prep' ? '准备：1 分钟' : s.phase === 'part2' ? '答题：2 分钟' : ''}</p>` : `<h2 class="question-text">Thank you.</h2><p class="mock-stage-note">${s.state === 'complete' ? '已完成' : ''}</p>`}`;
    $('mock-source').textContent = '';
    $('mock-report-section').hidden = false;
    if (!s.report) this.bridge.placeholder?.('mock-report-section');
    if (s.report) {
      this.bridge.report(s.report, s, 'mock-report-section', 'mock-');
      const retry = document.createElement('button'); retry.className = 'secondary'; retry.textContent = '重新评估本轮回答'; retry.id = 'mock-retry-assessment';
      retry.onclick = () => void this.retry(); $('mock-report-section').querySelector('.report-actions').prepend(retry);
      this.bridge.history(s);
    }
    this.controls(); this.updateTimer();
  }
  assessmentNotice() {
    const report = this.session?.report;
    if (report?.status === 'input_error') {
      const reason = this.bridge.assessmentError?.(report) || report.limitations?.[0] || '评分接口未返回结果。';
      this.notice(`评分未完成：${reason} 原回答已保留，可重新评估，无需重练。`, true);
      $('mock-indicator').textContent = '评分未完成';
    } else if (report?.status === 'unconfigured' || report?.status === 'insufficient_evidence' && !this.bridge.config()?.scoring_enabled) {
      this.notice('回答已保留，配置评分模型后可重新评估。'); $('mock-indicator').textContent = '待评分';
    } else {
      this.notice('评分已完成'); $('mock-indicator').textContent = '已完成';
    }
  }
  showGrading() {
    this.notice('评分中…'); $('mock-indicator').textContent = '评分中'; $('mock-stage-badge').textContent = '评分中';
    if (!this.session.report && this.session.answers?.length) this.bridge.history({ ...this.session, state: 'grading', report: null });
    const section = $('mock-report-section'); section.setAttribute('aria-busy', 'true');
    const state = section.querySelector('.preview-state'); if (state) state.textContent = '评分中';
    this.controls();
  }
  restore() {
    if (this.restoreTask || this.session) return this.restoreTask || Promise.resolve();
    let sid;
    try { sid = localStorage.getItem(this.storageKey); } catch {}
    sid ||= this.bridge.savedMock?.()?.id;
    if (!sid || sid === this.ignoredPreviousId || !/^[a-zA-Z0-9_-]+$/.test(sid)) return Promise.resolve();
    const previous = this.bridge.savedMock?.();
    if (previous?.id === sid && (previous.state === 'paused' || previous.state === 'complete' && previous.report?.status !== 'input_error')) {
      this.ignoredPreviousId = sid; return Promise.resolve();
    }
    this.busy = true; this.controls();
    this.restoreTask = (async () => {
      try {
        const state = await this.bridge.api(`/api/mock/${sid}`);
        if (this.session) return;
        const saved = this.bridge.savedMock?.();
        if (state.state === 'paused' || state.state === 'complete' && state.report?.status !== 'input_error' && !(saved?.id === sid && saved.state === 'grading')) {
          this.ignoredPreviousId = sid; return;
        }
        this.render(state);
        if (state.phase === 'closing' && !state.report) await this.complete({ skipClosing: true });
        else if (state.report) this.assessmentNotice();
        else { this.suspended = false; await this.pause('已暂停'); }
      } catch { this.notice('本轮会话暂不可用，可在练习记录中查看已保存内容。', true); }
      finally { this.restoreTask = null; this.busy = false; this.controls(); }
    })();
    return this.restoreTask;
  }
  action(action, extra = {}) {
    const body = { revision: this.session.revision, ...extra };
    const sid = this.session.id;
    this.inFlight = (async () => {
      try {
        const state = await this.bridge.api(`/api/mock/${sid}/${action}`, body);
        this.session = state; return state;
      } catch (error) {
        // Recovery belongs to the same operation. A navigation pause must wait
        // for its accepted revision before sending the next mutation.
        try {
          const state = await this.bridge.api(`/api/mock/${sid}`);
          if (state.revision > body.revision || (action === 'ready' && state.state === 'complete')) { this.session = state; return state; }
        } catch {}
        this.pending = { action, body };
        throw error;
      }
    })();
    return this.inFlight;
  }
  cancelSpeech() { this.token++; this.bridge.voice.cancel(); }
  say(text) {
    return this.bridge.voice.speak(text, { rate: this.bridge.questionRate?.() || 1 });
  }
  async openCapture() {
    if (this.capture) return;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('当前浏览器不支持录音，请使用 Chrome 或 Edge 打开本地页面。');
    let stream, context;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      if (this.suspended) throw Object.assign(new Error('已暂停'), { name: 'AbortError' });
      context = new AudioContext({ sampleRate: this.audio.rate });
      if (context.sampleRate !== this.audio.rate) throw new Error('浏览器未支持本轮采样率，请换用 Chrome 或 Edge。');
      await context.audioWorklet.addModule('/recorder-worklet.js'); await context.resume();
      if (this.suspended) throw Object.assign(new Error('已暂停'), { name: 'AbortError' });
      const node = new AudioWorkletNode(context, 'speaking-recorder', { processorOptions: { maxSeconds: Math.max(.25, 1800 - this.audio.samples / this.audio.rate) } });
      const source = context.createMediaStreamSource(stream); const mute = context.createGain(); mute.gain.value = 0;
      source.connect(node); node.connect(mute); mute.connect(context.destination);
      this.capture = { stream, context, node };
      let lastMeter = 0;
      node.port.onmessage = event => {
        if (event.data.type === 'done') {
          if (this.stopResolve) { const resolve = this.stopResolve; this.stopResolve = null; resolve(); }
          else if (event.data.reason === 'limit') void this.pause('已达到 30 分钟录音资源上限，请查看当前反馈或重新开始。');
          return;
        }
        if (event.data.type !== 'data') return;
        const rms = this.audio.append(event.data.data);
        if (this.audio.samples - lastMeter > this.audio.rate / 10) {
          lastMeter = this.audio.samples;
          document.querySelectorAll('#mock-waveform i').forEach((bar, i) => { bar.style.height = `${5 + Math.min(1, rms * 12) * 24 * (.4 + Math.abs(Math.sin(i * .8 + this.audio.samples / 5000)) * .6)}px`; });
        }
        if (!this.busy && this.session?.state === 'listening' && this.session.phase !== 'part2' && $('mock-auto-stop').checked && this.audio.silenceEnded) void this.finishAnswer();
      };
      const interrupted = () => { if (this.active && !this.busy) void this.pause('麦克风中断，实战已暂停。允许麦克风后可继续。'); };
      stream.getAudioTracks().forEach(track => track.addEventListener('ended', interrupted));
      context.onstatechange = () => { if (context.state === 'suspended') interrupted(); };
    } catch (error) { stream?.getTracks().forEach(t => t.stop()); if (context) await context.close(); throw error; }
    this.controls();
  }
  async closeCapture() {
    const capture = this.capture;
    if (!capture) return;
    if (capture.closing) return capture.closing;
    capture.closing = this.drainCapture(capture);
    return capture.closing;
  }
  async drainCapture(capture) {
    // Drain preceding worklet messages so the last spoken frames are retained.
    if (capture.context.state === 'running') await new Promise(resolve => { this.stopResolve = resolve; capture.node.port.postMessage('stop'); setTimeout(() => { if (this.stopResolve === resolve) { this.stopResolve = null; resolve(); } }, 1000); });
    if (this.capture === capture) this.capture = null;
    capture.context.onstatechange = null; capture.stream.getTracks().forEach(t => t.stop());
    capture.node.disconnect(); try { await capture.context.close(); } catch {}
    this.controls();
  }
  answerPayload() {
    const chunks = this.audio.finish();
    const count = chunks.reduce((n, c) => n + c.length, 0);
    return { question_id: this.session.question?.id, ...(count >= this.audio.rate / 100 ? { audio: toBase64(encodeWav(chunks, this.audio.rate)) } : {}) };
  }
  async start(restart = false) {
    if (this.busy || this.restoreTask || this.completionTask || this.bridge.voicePreviewing?.()) return;
    if (!this.bridge.voice.ready) { this.notice('请先在「考官口音」选择一个可用声音。当前浏览器未提供所选声音，可以换用有英语语音的浏览器。', true); return; }
    this.suspended = false;
    this.skipClosing = false;
    this.startDone = new Promise(resolve => { this.resolveStart = resolve; });
    this.busy = true; this.cancelSpeech(); this.controls(); this.notice(restart ? '正在重新开始一轮实战…' : '正在准备麦克风…');
    try {
      await this.closeCapture();
      if (this.session && restart) { await this.bridge.api(`/api/mock/${this.session.id}/discard`, {}); this.session = null; }
      this.audio = new ExamAudio(); this.pending = null; this.countdown.set(null);
      if (this.url) URL.revokeObjectURL(this.url); this.url = null;
      $('mock-playback').hidden = true; $('mock-download').hidden = true;
      this.bridge.playback?.(false);
      await this.openCapture();
      if (this.suspended) return;
      this.render(await this.bridge.api('/api/mock', {}));
      if (!this.suspended) this.notice('录音中');
    } catch (error) { await this.closeCapture(); if (error.name !== 'AbortError') this.notice(error.name === 'NotAllowedError' ? '麦克风权限未获得。允许权限后点击开始实战。' : error.message, true); }
    finally { this.resolveStart(); this.startDone = null; this.busy = !!this.pauseTask; this.controls(); }
    if (this.active && this.capture) await this.advance();
  }
  async advance() {
    if (this.session?.phase === 'closing') return this.complete();
    if (this.busy || this.speaking || !this.active || this.pending) return;
    this.busy = false; const token = ++this.token;
    try {
      if (this.session.state === 'prompt') {
        $('mock-indicator').textContent = '考官正在说话'; this.controls();
        // Part 2 speech contains transition instructions only, never the card.
        this.speaking = true; this.controls();
        try { await this.say(this.session.prompt); } finally { this.speaking = false; }
        if (token !== this.token || !this.active) return;
        this.busy = true; this.controls();
        this.render(await this.action('ready')); this.pending = null;
      }
      if (this.suspended || token !== this.token) return;
      if (this.session.state === 'listening') this.beginAnswer();
    } catch (error) {
      if (token !== this.token) return;
      this.notice(error.message, true);
      this.busy = false;
      if (this.active && this.session.state === 'prompt') await this.pause(error.message);
      else this.offerRetry();
    } finally { if (token === this.token) { this.busy = false; this.controls(); } }
  }
  complete({ skipClosing = false } = {}) {
    if (this.completionTask) return this.completionTask;
    if (this.session?.phase !== 'closing') return Promise.resolve();
    if (this.session.report) { this.assessmentNotice(); return Promise.resolve(); }
    this.finishing = true; this.busy = true; this.countdown.freeze(); this.controls();
    this.notice('实战已结束，正在准备评分…');
    this.completionTask = (async () => {
      try {
        // Saving and assessment belong to the completed exam, independently
        // of navigation or cancellation of the examiner's closing speech.
        await this.closeCapture(); await this.download();
        if (!skipClosing && !this.skipClosing) {
          try { await this.say(this.session.prompt); } catch { /* A failed closing voice must not prevent grading. */ }
        }
        this.grading = true; this.showGrading();
        let state = this.session;
        if (state.state === 'prompt') { state = await this.action('ready'); this.pending = null; }
        // A recovered GET can see complete while the server is still grading.
        // Keep polling that same session instead of restarting the exam.
        const deadline = performance.now() + 10 * 60 * 1000;
        while (!state.report && state.state === 'complete' && performance.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 1500));
          state = await this.bridge.api(`/api/mock/${state.id}`);
        }
        if (!state.report) throw new Error('评分仍未返回，原回答已保留，可稍后重新评估。');
        this.render(state); this.assessmentNotice();
      } catch (error) {
        this.notice(`评分未完成：${error.message} 原回答已保留，无需重练。`, true);
        $('mock-indicator').textContent = '评分未完成'; this.offerRetry();
      } finally {
        this.finishing = false; this.grading = false; this.busy = false; this.completionTask = null;
        $('mock-report-section').setAttribute('aria-busy', 'false'); this.controls();
      }
    })();
    return this.completionTask;
  }
  leave() {
    this.skipClosing = true;
    if (this.grading || this.completionTask) return this.completionTask || this.inFlight;
    if (this.session?.phase === 'closing') return this.complete({ skipClosing: true });
    return this.pause('已暂停');
  }
  beginAnswer() {
    this.audio.begin(this.session.phase === 'part2' ? Math.max(0, 120 - this.session.draft_duration) : Math.max(0, 600 - this.session.draft_duration));
    $('mock-indicator').textContent = '正在听你的回答';
    this.notice(this.session.phase === 'part2' ? '答题：2 分钟' : '录音中');
  }
  updateTimer() {
    $('mock-total-time').textContent = time(this.audio.samples / this.audio.rate);
    const s = this.session; if (!s) return;
    this.updateProgress();
    const remaining = this.countdown.remaining;
    $('mock-timer').textContent = remaining == null ? time(this.audio.answerSeconds + s.draft_duration) : time(remaining);
    $('mock-hint').textContent = s.state === 'paused' ? '已暂停' : s.state === 'complete' ? '' : s.phase === 'part2_prep' ? '准备' : s.phase === 'part2' ? '答题' : '';
    if (this.busy || this.pending || !this.capture || !this.active || remaining == null || remaining > 0) return;
    if (s.state === 'preparing') void this.finishPreparation();
    if (s.state === 'listening' && s.phase === 'part2') void this.finishAnswer();
  }
  async finishPreparation() {
    this.busy = true; this.controls();
    try { this.render(await this.action('tick')); this.pending = null; }
    catch (error) { this.notice(error.message, true); this.offerRetry(); }
    finally { this.busy = false; this.controls(); }
    if (this.session.state === 'prompt') await this.advance();
  }
  async finishAnswer() {
    if (this.busy || this.pending || this.session?.state !== 'listening') return;
    this.busy = true; this.controls();
    const body = this.answerPayload();
    if (!body.audio && !this.session.draft_duration) { this.busy = false; this.beginAnswer(); this.controls(); this.notice('尚未收到录音，请说完回答再进入下一题。', true); return; }
    try {
      this.render(await this.action('answer', body)); this.pending = null;
    } catch (error) { this.notice(error.message + ' 录音已在浏览器中保留，可重试提交。', true); this.offerRetry(); }
    finally { this.busy = false; this.controls(); }
    if (this.session.state === 'prompt' && !this.pending) await this.advance();
  }
  pause(reason) {
    if (this.grading || this.completionTask) return this.completionTask || this.inFlight;
    if (this.session?.phase === 'closing') return this.complete({ skipClosing: true });
    if (this.session?.state === 'complete') return Promise.resolve();
    if (this.pauseTask) return this.pauseTask;
    if (!this.active && !this.busy && !this.capture) return Promise.resolve();
    this.suspended = true; this.busy = true;
    if (this.speaking) this.cancelSpeech(); else this.token++;
    this.countdown.freeze(); this.controls();
    this.notice('正在暂停并评估已经说出的回答…');
    this.bridge.loading?.('mock-report-section', true);
    this.pauseTask = (async () => {
      try {
        await this.closeCapture();
        await this.startDone;
        if (this.session) await this.download();
        await this.inFlight?.catch(() => {});
        if (!this.session) return;
        if (!['paused', 'complete'].includes(this.session.state)) {
          const body = this.session.state === 'listening' ? (this.pending?.action === 'answer' ? { ...this.pending.body } : this.answerPayload()) : {};
          this.render(await this.action('pause', body)); this.pending = null;
        }
        this.notice(typeof reason === 'string' ? reason : '已暂停');
        $('mock-indicator').textContent = '已暂停';
      } catch (error) { this.notice(error.message, true); if (this.session) await this.download(); this.offerRetry(); }
      finally { this.pauseTask = null; this.busy = false; this.controls(); }
    })();
    return this.pauseTask;
  }
  async resume() {
    if (this.busy || this.bridge.voicePreviewing?.() || this.session?.state !== 'paused') return;
    if (!this.bridge.voice.ready) { this.notice('请先在「考官口音」选择一个可用声音，再继续实战。', true); return; }
    this.suspended = false; this.busy = true; this.controls();
    try {
      if (this.audio.samples >= this.audio.rate * 1800) throw new Error('已达到录音资源上限，请重新开始。');
      await this.openCapture(); this.render(await this.action('resume')); this.pending = null;
      $('mock-playback').hidden = true; $('mock-download').hidden = true;
      this.notice('已继续');
    } catch (error) { await this.closeCapture(); this.notice(error.name === 'NotAllowedError' ? '请允许麦克风后再继续。' : error.message, true); }
    finally { this.busy = false; this.controls(); }
    if (this.active && this.capture) await this.advance();
  }
  offerRetry() {
    if (!this.pending) return;
    const button = document.createElement('button'); button.className = 'secondary'; button.textContent = '重试当前操作';
    button.onclick = async () => {
      if (this.busy) return; this.busy = true; this.controls();
      const pending = this.pending;
      try {
        const s = await this.bridge.api(`/api/mock/${this.session.id}`);
        if (s.revision === pending.body.revision && s.state !== 'complete') this.render(await this.bridge.api(`/api/mock/${s.id}/${pending.action}`, pending.body));
        else this.render(s);
        this.pending = null; button.remove();
        if (['paused', 'complete'].includes(this.session.state)) { await this.closeCapture(); await this.download(); }
      } catch (error) { this.notice(error.message, true); this.offerRetry(); }
      finally { this.busy = false; this.controls(); }
      if (this.active && this.capture) await this.advance();
    };
    $('mock-status').append(document.createTextNode(' '), button);
  }
  async download() {
    if (!this.audio.samples) return;
    if (this.url) URL.revokeObjectURL(this.url);
    const blob = new Blob([encodeWav(this.audio.all, this.audio.rate)], { type: 'audio/wav' });
    this.url = URL.createObjectURL(blob);
    $('mock-playback').src = this.url; $('mock-playback').hidden = false;
    this.bridge.playback?.(true);
    $('mock-download').href = this.url; $('mock-download').hidden = false;
    if (this.bridge.recording) await this.bridge.recording(this.session.id, blob);
  }
  async retry() {
    if (this.busy) return;
    if (!this.bridge.config()?.scoring_enabled) { this.bridge.settings(); return; }
    this.busy = true; this.grading = true; this.showGrading(); $('mock-retry-assessment').disabled = true;
    try {
      this.inFlight = this.bridge.api(`/api/mock/${this.session.id}/retry`, {});
      this.render(await this.inFlight); this.assessmentNotice();
    }
    catch (error) { this.notice(`评分未完成：${error.message} 原回答已保留，可再次重试。`, true); }
    finally { this.busy = false; this.grading = false; $('mock-report-section').setAttribute('aria-busy', 'false'); this.controls(); if ($('mock-retry-assessment')) $('mock-retry-assessment').disabled = false; }
  }
}
