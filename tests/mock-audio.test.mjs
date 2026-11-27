import assert from 'node:assert/strict';
import { ExamAudio, ExamCountdown } from '../web/mock-audio.mjs';
import { encodeWav } from '../web/audio.mjs';

const rate = 24000;
const audio = new ExamAudio(rate);
audio.append(new Float32Array(rate).fill(.8)); // examiner, not an answer
audio.begin(120);
audio.append(new Float32Array(rate * 121).fill(.2)); // delayed main-thread timer
const answer = audio.finish();
assert.equal(answer.reduce((n, c) => n + c.length, 0), rate * 120);
assert.equal(answer[0][0], new Float32Array([.2])[0]);
assert.equal(encodeWav(answer, rate).byteLength, 44 + rate * 120 * 2);
assert.equal(audio.all.reduce((n, c) => n + c.length, 0), rate * 122);
audio.append(new Float32Array(rate).fill(.6)); // next examiner question
audio.begin();
audio.append(new Float32Array(rate).fill(.3));
audio.append(new Float32Array(rate * 3));
assert.equal(audio.silenceEnded, false, 'three seconds must not advance the question');
audio.append(new Float32Array(rate * 2 - 1));
assert.equal(audio.silenceEnded, false, '4.999 seconds must not advance the question');
audio.append(new Float32Array(1));
assert.equal(audio.silenceEnded, true, 'advance only after five full seconds of silence');
const second = audio.finish();
assert.equal(second.reduce((n, c) => n + c.length, 0), rate * 6);
assert.equal(second[0][0], new Float32Array([.3])[0]);
assert.equal(audio.silenceEnded, false);
audio.begin(); audio.append(new Float32Array(rate * 10));
assert.equal(audio.silenceEnded, false, 'silence alone must not submit an unanswered question');
audio.finish();

let now = 0;
const countdown = new ExamCountdown(() => now);
countdown.set(60); now = 17000; assert.equal(countdown.remaining, 43);
countdown.freeze(); now = 1000000; assert.equal(countdown.remaining, 43);
countdown.set(43); now += 43000; assert.equal(countdown.remaining, 0);
countdown.set(120); now += 1200000; assert.equal(countdown.remaining, 0);
console.log('PASS: continuous archive, examiner exclusion, exact 120s answer clipping, silence detection, frozen and resumed timers.');
