import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { encodeWav } from '../web/audio.mjs';

const rate = 24000;
const wav = encodeWav([new Float32Array(rate * 121).fill(0.2)], rate, 120);
assert.equal(wav.byteLength, 44 + rate * 120 * 2);
assert.equal(new DataView(wav).getUint32(24, true), rate);
assert.equal(new DataView(wav).getUint32(40, true), rate * 120 * 2);
const clipped = new DataView(encodeWav([new Float32Array([-2, 0, 2])], rate));
assert.equal(clipped.getInt16(44, true), -32768); assert.equal(clipped.getInt16(48, true), 32767);

let Processor; const messages = [];
class MockProcessor { constructor() { this.port = { postMessage: message => messages.push(message) }; } }
const sandbox = { AudioWorkletProcessor: MockProcessor, Float32Array, sampleRate: rate, registerProcessor: (name, cls) => { Processor = cls; } };
vm.runInNewContext(fs.readFileSync(new URL('../web/recorder-worklet.js', import.meta.url), 'utf8'), sandbox);
const recorder = new Processor({ processorOptions: { maxSeconds: 120 } });
for (let n = 0; n < Math.ceil(rate * 121 / 128); n++) recorder.process([[new Float32Array(128).fill(.1)]]);
assert.equal(messages.filter(m => m.type === 'data').reduce((n, m) => n + m.data.length, 0), rate * 120);
assert.equal(messages.filter(m => m.type === 'done').length, 1);
assert.equal(messages.at(-1).reason, 'limit');
messages.length = 0;
const manual = new Processor({ processorOptions: { maxSeconds: 600 } });
manual.process([[new Float32Array(128)]]); manual.port.onmessage({ data: 'stop' }); manual.process([[new Float32Array(128)]]);
assert.equal(messages.filter(m => m.type === 'data').length, 1); assert.equal(messages.at(-1).reason, 'manual');
console.log('PASS: PCM WAV encoding, amplitude clipping, exact 120-second capture cutoff, manual stop.');
