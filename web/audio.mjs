export function encodeWav(chunks, sampleRate, maxSeconds = Infinity) {
  const count = Math.min(chunks.reduce((n, c) => n + c.length, 0), Math.floor(sampleRate * maxSeconds));
  const buffer = new ArrayBuffer(44 + count * 2);
  const view = new DataView(buffer);
  const write = (offset, s) => { for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i)); };
  write(0, 'RIFF'); view.setUint32(4, 36 + count * 2, true); write(8, 'WAVE'); write(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  write(36, 'data'); view.setUint32(40, count * 2, true);
  let index = 0;
  for (const chunk of chunks) for (const value of chunk) {
    if (index >= count) break;
    const sample = Math.max(-1, Math.min(1, value));
    view.setInt16(44 + index++ * 2, sample < 0 ? sample * 32768 : sample * 32767, true);
  }
  return buffer;
}

export function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

// Audio belongs in IndexedDB, not localStorage or a temporary blob URL.
export class RecordingStore {
  constructor(indexedDB = globalThis.indexedDB, name = 'ielts-speaking-recordings') { this.indexedDB = indexedDB; this.name = name; this.connection = null; }
  open() {
    if (!this.indexedDB) return Promise.reject(new Error('当前浏览器无法保存录音。'));
    if (!this.connection) this.connection = new Promise((resolve, reject) => {
      const request = this.indexedDB.open(this.name, 1);
      let failed = false;
      const fail = () => { failed = true; this.connection = null; reject(new Error('录音保存失败，请下载备份。')); };
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('clips', { keyPath: 'id' });
        store.createIndex('session', 'sessionId');
      };
      request.onerror = fail; request.onblocked = fail;
      request.onsuccess = () => {
        if (failed) { request.result.close(); return; }
        const database = request.result;
        database.onversionchange = () => { database.close(); this.connection = null; };
        resolve(database);
      };
    });
    return this.connection;
  }
  async transaction(mode, operation) {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('clips', mode);
      const request = operation(transaction.objectStore('clips'));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onabort = transaction.onerror = () => reject(new Error('录音存储失败，请下载备份。'));
    });
  }
  save(sessionId, clipId, blob, { question, part, duration } = {}) {
    return this.transaction('readwrite', store => store.put({ id: JSON.stringify([sessionId, clipId]), sessionId, clipId, blob, question, part, duration, savedAt: Date.now() }));
  }
  async forSession(sessionId) {
    const clips = await this.transaction('readonly', store => store.index('session').getAll(sessionId));
    return clips.sort((a, b) => a.savedAt - b.savedAt);
  }
  clear() { return this.transaction('readwrite', store => store.clear()); }
  removeSessions(ids) {
    const removed = new Set(ids);
    if (!removed.size) return Promise.resolve();
    return this.transaction('readwrite', store => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result; if (!cursor) return;
        if (removed.has(cursor.value.sessionId)) cursor.delete();
        cursor.continue();
      };
      return request;
    });
  }
}

// Free Web Speech voices. Locale matching is deliberate: unavailable accents
// must never silently use an unrelated English voice.
export const ACCENTS = [
  { locale: 'en-GB', label: '英式英语', english: 'British English' },
  { locale: 'en-US', label: '美式英语', english: 'American English' },
];
export const VOICE_PROFILES = [
  { id: 'en-GB-male', locale: 'en-GB', gender: 'male', label: '英式 · 男声', english: 'British / Male' },
  { id: 'en-GB-female', locale: 'en-GB', gender: 'female', label: '英式 · 女声', english: 'British / Female' },
  { id: 'en-US-male', locale: 'en-US', gender: 'male', label: '美式 · 男声', english: 'American / Male' },
  { id: 'en-US-female', locale: 'en-US', gender: 'female', label: '美式 · 女声', english: 'American / Female' },
];
export function voiceGender(voice) {
  if (voice.localVoiceId && ['male', 'female'].includes(voice.gender)) return voice.gender;
  const name = String(voice.name || '');
  if (/\b(female|zira|hazel|susan|libby|sonia|jenny|aria|samantha|victoria|ava|serena|moira)\b/i.test(name)) return 'female';
  if (/\b(male|david|mark|guy|george|ryan|daniel|oliver|alex|fred|aaron|reed)\b/i.test(name)) return 'male';
  return null;
}
const normalise = lang => String(lang || '').replace(/_/g, '-').toLowerCase();
const voiceId = voice => voice.voiceURI || `${voice.name}|${voice.lang}`;

export class ExaminerVoice {
  constructor({ synthesis = globalThis.speechSynthesis, Utterance = globalThis.SpeechSynthesisUtterance, storage, localSpeech = null, requireProfile = false, onChange = () => {} } = {}) {
    this.synthesis = synthesis; this.Utterance = Utterance; this.onChange = onChange;
    this.locale = 'en-GB'; this.preferredVoice = ''; this.voices = []; this.finish = null;
    this.gender = null; this.requireProfile = requireProfile;
    this.localSpeech = localSpeech; this.localVoices = [];
    try { this.storage = storage ?? globalThis.localStorage; } catch {}
    let saved;
    try { saved = JSON.parse(this.storage?.getItem('speakwell-voice') || 'null'); } catch {}
    this.autoSelect = !ACCENTS.some(a => a.locale === saved?.locale);
    if (!this.autoSelect) { this.locale = saved.locale; this.preferredVoice = saved.voice || ''; }
    if (['male', 'female'].includes(saved?.gender)) this.gender = saved.gender;
    this.refresh();
    this.synthesis?.addEventListener?.('voiceschanged', () => { this.refresh(); this.onChange(); });
  }
  refresh() {
    this.voices = [...(this.synthesis?.getVoices() || []), ...this.localVoices];
    if (this.requireProfile && !this.gender && this.preferredVoice) {
      const savedVoice = this.voices.find(v => voiceId(v) === this.preferredVoice);
      this.gender = voiceGender(savedVoice || { name: this.preferredVoice });
    }
    if (this.requireProfile && (this.autoSelect || !this.gender)) {
      const profile = VOICE_PROFILES.find(p => (this.autoSelect || p.locale === this.locale) && this.available(p.locale, p.gender).length);
      if (profile) { this.locale = profile.locale; this.gender = profile.gender; this.autoSelect = false; }
    }
    if (this.autoSelect) {
      const first = ACCENTS.find(a => this.available(a.locale).length);
      if (first) { this.locale = first.locale; this.autoSelect = false; }
    }
  }
  available(locale = this.locale, gender = this.gender) {
    return this.voices.filter(v => normalise(v.lang) === normalise(locale) || normalise(v.lang).startsWith(normalise(locale) + '-'))
      .filter(v => gender ? voiceGender(v) === gender : !this.requireProfile)
      .sort((a, b) => Number(b.default) - Number(a.default) || String(a.name).localeCompare(String(b.name)));
  }
  get voice() { const choices = this.available(); return choices.find(v => voiceId(v) === this.preferredVoice) || choices[0] || null; }
  setLocalVoices(voices) {
    this.localVoices = voices.filter(v => v && ACCENTS.some(a => a.locale === v.lang) && ['male', 'female'].includes(v.gender) && typeof v.id === 'string').map(v => ({ name: v.name, lang: v.lang, gender: v.gender, localVoiceId: v.id, voiceURI: 'local:' + v.id, localService: true }));
    this.refresh(); this.onChange();
  }
  get ready() { return !!(this.voice && (this.voice.localVoiceId ? this.localSpeech : this.synthesis && this.Utterance)); }
  get speaking() { return !!this.finish; }
  get profile() { return VOICE_PROFILES.find(p => p.locale === this.locale && p.gender === this.gender) || null; }
  id(voice) { return voiceId(voice); }
  save() { try { this.storage?.setItem('speakwell-voice', JSON.stringify({ locale: this.locale, gender: this.gender, voice: this.preferredVoice })); } catch {} }
  selectProfile(id) {
    const profile = VOICE_PROFILES.find(p => p.id === id);
    if (!profile || !this.available(profile.locale, profile.gender).length) return false;
    this.locale = profile.locale; this.gender = profile.gender; this.preferredVoice = ''; this.autoSelect = false; this.save(); this.onChange(); return true;
  }
  select(locale) {
    if (!ACCENTS.some(a => a.locale === locale) || !this.available(locale).length) return false;
    this.locale = locale; this.preferredVoice = ''; this.autoSelect = false; this.save(); this.onChange(); return true;
  }
  selectVoice(id) {
    if (!this.available().some(v => voiceId(v) === id)) return false;
    this.preferredVoice = id; this.save(); this.onChange(); return true;
  }
  cancel() {
    // Settle even when the browser emits no event for a cancelled utterance.
    this.finish?.(Object.assign(new Error('朗读已取消。'), { name: 'AbortError' }));
    this.localSpeech?.cancel();
    this.synthesis?.cancel();
  }
  speak(text, { rate = 1 } = {}) {
    this.cancel(); this.refresh();
    if (!this.ready) return Promise.reject(new Error(`本机未提供${ACCENTS.find(a => a.locale === this.locale)?.label || '所选口音'}声音，请在「考官口音」中选择可用声音。`));
    const speed = [.75, 1, 1.25, 1.5, 2].includes(Number(rate)) ? Number(rate) : 1;
    const voice = this.voice;
    return new Promise((resolve, reject) => {
      let done = false, watchdog;
      const finish = error => {
        if (done) return; done = true; clearTimeout(watchdog); this.finish = null;
        error ? reject(error) : resolve(); this.onChange();
      };
      this.finish = finish;
      watchdog = setTimeout(() => { finish(new Error('声音播放超时，请重新试听。')); this.localSpeech?.cancel(); this.synthesis?.cancel(); }, Math.max(30000, text.length * 150 / speed));
      this.onChange();
      if (voice.localVoiceId) {
        Promise.resolve(this.localSpeech.play(text, voice.localVoiceId, speed)).then(() => finish(), error => finish(error));
      } else {
        const utterance = new this.Utterance(text);
        utterance.voice = voice; utterance.lang = this.locale; utterance.rate = .92 * speed;
        utterance.onend = () => finish();
        utterance.onerror = () => finish(new Error('声音播放失败，请检查设备音量或换一个可用声音后再试。'));
        try { this.synthesis.speak(utterance); } catch { finish(new Error('浏览器无法播放所选声音，请换一个声音后再试。')); }
      }
    });
  }
}

export class LocalSpeechPlayer {
  constructor({ fetchImpl = globalThis.fetch, createAudio = () => new Audio() } = {}) { this.fetch = fetchImpl; this.createAudio = createAudio; this.controller = null; this.audio = null; this.url = null; }
  cancel() {
    this.controller?.abort(); this.controller = null;
    this.audio?.pause(); this.audio = null;
    if (this.url) URL.revokeObjectURL(this.url); this.url = null;
  }
  async play(text, voice_id, rate = 1) {
    this.cancel();
    const controller = new AbortController(); this.controller = controller;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 25000);
    try {
      const response = await this.fetch('/api/speech', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Practice-Client': '1' }, body: JSON.stringify({ voice_id, text }), signal: controller.signal });
      const data = await response.json();
      clearTimeout(timeout);
      if (!response.ok) throw new Error(data.error || '本机声音暂不可用。');
      if (controller.signal.aborted) throw Object.assign(new Error('朗读已取消。'), { name: 'AbortError' });
      const bytes = Uint8Array.from(atob(data.audio), c => c.charCodeAt(0));
      const audio = this.createAudio(); this.audio = audio;
      audio.defaultPlaybackRate = audio.playbackRate = [.75, 1, 1.25, 1.5, 2].includes(Number(rate)) ? Number(rate) : 1;
      this.url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' })); audio.src = this.url;
      await new Promise((resolve, reject) => {
        audio.onended = resolve;
        audio.onerror = () => reject(new Error('本机声音播放失败，请重试。'));
        controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('朗读已取消。'), { name: 'AbortError' })), { once: true });
        Promise.resolve(audio.play()).catch(reject);
      });
    } catch (error) { if (timedOut) throw new Error('本机声音生成超时，请重试。'); throw error; }
    finally { clearTimeout(timeout); if (this.controller === controller) this.cancel(); }
  }
}
