// Sample positions, rather than UI timer callbacks, define each scored answer.
export class ExamAudio {
  constructor(rate = 24000) { this.rate = rate; this.chunks = []; this.samples = 0; this.window = null; }
  append(data) {
    this.chunks.push({ start: this.samples, data }); this.samples += data.length;
    const w = this.window;
    if (!w) return 0;
    const rms = Math.sqrt(data.reduce((n, v) => n + v * v, 0) / data.length);
    if (rms > .013) { w.lastSpeech = this.samples; w.spoken += data.length; }
    return rms;
  }
  begin(maxSeconds = 600) { this.window = { start: this.samples, maxSeconds, lastSpeech: this.samples, spoken: 0 }; }
  get answerSeconds() { return this.window ? Math.min((this.samples - this.window.start) / this.rate, this.window.maxSeconds) : 0; }
  get silenceEnded() { return !!this.window && this.window.spoken > this.rate * .5 && this.samples - this.window.lastSpeech >= this.rate * 5; }
  slice(start, end) {
    const result = [];
    for (const c of this.chunks) {
      if (c.start >= end) break;
      if (c.start + c.data.length <= start) continue;
      result.push(c.data.subarray(Math.max(0, start - c.start), Math.min(c.data.length, end - c.start)));
    }
    return result;
  }
  finish() {
    if (!this.window) return [];
    const w = this.window; this.window = null;
    return this.slice(w.start, Math.min(this.samples, w.start + Math.floor(this.rate * w.maxSeconds)));
  }
  get all() { return this.chunks.map(c => c.data); }
}

export class ExamCountdown {
  constructor(now = () => performance.now()) { this.now = now; this.deadline = null; }
  set(seconds) { this.frozen = false; this.deadline = seconds == null ? null : this.now() + seconds * 1000; }
  freeze() { this.snapshot = this.remaining; this.frozen = true; }
  get remaining() { return this.frozen ? this.snapshot : this.deadline == null ? null : Math.max(0, (this.deadline - this.now()) / 1000); }
}
