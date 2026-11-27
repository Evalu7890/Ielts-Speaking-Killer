class SpeakingRecorder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.remaining = Math.floor((options.processorOptions.maxSeconds || 600) * sampleRate);
    this.active = true;
    this.port.onmessage = event => {
      if (event.data === 'stop' && this.active) {
        this.active = false;
        this.port.postMessage({ type: 'done', reason: 'manual' });
      }
    };
  }
  process(inputs) {
    if (!this.active) return true;
    const channels = inputs[0];
    if (!channels?.length) return true;
    const length = Math.min(channels[0].length, this.remaining);
    const data = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      for (const channel of channels) data[i] += channel[i] / channels.length;
    }
    this.port.postMessage({ type: 'data', data }, [data.buffer]);
    this.remaining -= length;
    if (this.remaining <= 0) {
      this.active = false;
      this.port.postMessage({ type: 'done', reason: 'limit' });
    }
    return true;
  }
}
registerProcessor('speaking-recorder', SpeakingRecorder);
