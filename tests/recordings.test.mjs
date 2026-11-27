import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { RecordingStore, encodeWav } from '../web/audio.mjs';

const database = new IDBFactory();
const first = new RecordingStore(database);
const wav = new Blob([encodeWav([new Float32Array([.2, -.4, .6])], 24000)], { type: 'audio/wav' });
await first.save('practice', 'question-1', wav, { question: { id: 'question-1', text: 'A question' }, part: 1, duration: 3 / 24000 });
await first.save('other-session', 'question-1', wav, { part: 3 });

// A new store instance can replay byte-identical audio after the first caller
// and all temporary playback URLs have gone away.
const reopened = new RecordingStore(database);
const clips = await reopened.forSession('practice');
assert.equal(clips.length, 1); assert.equal(clips[0].question.text, 'A question');
assert.equal(clips[0].part, 1); assert.equal(clips[0].blob.type, 'audio/wav');
assert.deepEqual(new Uint8Array(await clips[0].blob.arrayBuffer()), new Uint8Array(await wav.arrayBuffer()));
assert.equal((await reopened.forSession('other-session')).length, 1);
assert.equal((await reopened.forSession('missing-session')).length, 0);

const replacement = new Blob([encodeWav([new Float32Array([.8, .1])], 24000)], { type: 'audio/wav' });
await reopened.save('practice', 'question-1', replacement, { part: 1 });
assert.equal((await first.forSession('practice')).length, 1, 'retrying a question does not duplicate its recording');
assert.equal((await first.forSession('practice'))[0].blob.size, replacement.size);

await assert.rejects(first.transaction('readwrite', store => {
  const request = store.put({ id: 'aborted', sessionId: 'practice', blob: wav });
  store.transaction.abort(); return request;
}), /录音存储失败/);
assert.equal((await first.forSession('practice')).length, 1, 'an aborted write cannot create a phantom recording');

await reopened.removeSessions(['practice']); assert.equal((await first.forSession('practice')).length, 0);
assert.equal((await first.forSession('other-session')).length, 1, 'cleanup cannot remove another session');
await reopened.clear(); assert.equal((await first.forSession('practice')).length, 0);
assert.equal((await first.forSession('other-session')).length, 0);
await assert.rejects(new RecordingStore(null).forSession('anything'), /无法保存录音/);
console.log('PASS: persistent recording round-trip, exact WAV bytes, session isolation, retry replacement, transaction failure and clearing recordings.');
