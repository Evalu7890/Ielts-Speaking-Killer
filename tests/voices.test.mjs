import assert from 'node:assert/strict';
import { ACCENTS, VOICE_PROFILES, ExaminerVoice, LocalSpeechPlayer, voiceGender, encodeWav, toBase64 } from '../web/audio.mjs';

const makeVoice = (lang, name = lang) => ({ lang, name, voiceURI: name });
function harness(voices = [], saved = null) {
  const memory = new Map(saved ? [['speakwell-voice', JSON.stringify(saved)]] : []);
  const events = new Map(), spoken = [];
  const synth = { voices, getVoices() { return this.voices; }, addEventListener(type, fn) { events.set(type, fn); }, speak(u) { spoken.push(u); }, cancel() {} };
  const storage = { getItem: k => memory.get(k), setItem: (k, v) => memory.set(k, v) };
  const examiner = new ExaminerVoice({ synthesis: synth, Utterance: function(text) { this.text = text; }, storage });
  return { examiner, synth, spoken, memory, events, storage };
}
const h = harness([makeVoice('en-GB', 'British'), makeVoice('en-US', 'American'), makeVoice('en-IN', 'Indian'), makeVoice('hi-IN', 'Hindi')]);
assert.deepEqual(ACCENTS.map(accent => accent.locale), ['en-GB', 'en-US']);
for (const lang of ['en-GB', 'en-US']) {
  assert.equal(h.examiner.select(lang), true);
  const reading = h.examiner.speak('What do you enjoy about your work?');
  const utterance = h.spoken.at(-1);
  assert.equal(utterance.lang, lang); assert.equal(utterance.voice.lang, lang); assert.equal(utterance.rate, .92);
  assert.equal(h.examiner.speaking, true); utterance.onend(); await reading;
  assert.equal(h.examiner.speaking, false);
}
for (const rate of [.75, 1, 1.25, 1.5, 2, 0, -1, 10, 'invalid']) {
  const reading = h.examiner.speak('Read at the selected speed.', { rate });
  const utterance = h.spoken.at(-1);
  assert.equal(utterance.rate, .92 * ([.75, 1, 1.25, 1.5, 2].includes(rate) ? rate : 1));
  utterance.onend(); await reading;
}
assert.equal(h.examiner.select('hi-IN'), false, 'Hindi is not Indian English');
assert.equal(h.examiner.select('en-IN'), false, 'the removed accent cannot be selected');
assert.equal(h.examiner.select('en-AU'), false, 'only British and American English are offered');
const migrated = harness([makeVoice('en-GB'), makeVoice('en-US')], { locale: 'en-IN', voice: 'Indian' });
assert.equal(migrated.examiner.locale, 'en-GB'); assert.equal(migrated.examiner.ready, true);

// A missing locale is unavailable, never substituted with another English voice.
const missing = harness([makeVoice('en-US')], { locale: 'en-GB' });
assert.equal(missing.examiner.ready, false);
await assert.rejects(missing.examiner.speak('Question'), /本机未提供英式英语/);
assert.equal(missing.spoken.length, 0);
assert.equal(missing.examiner.select('en-GB'), false);
assert.equal(missing.examiner.select('en-US'), true);

// Browser voices can arrive asynchronously; saved choices survive that event.
const lazy = harness([], { locale: 'en-US', voice: 'Second American' });
assert.equal(lazy.examiner.ready, false);
lazy.synth.voices = [makeVoice('en-US', 'First American'), makeVoice('en_US', 'Second American')];
lazy.events.get('voiceschanged')();
assert.equal(lazy.examiner.ready, true); assert.equal(lazy.examiner.voice.name, 'Second American');
lazy.examiner.selectVoice('First American');
const restored = new ExaminerVoice({ synthesis: lazy.synth, Utterance: function() {}, storage: lazy.storage });
assert.equal(restored.locale, 'en-US'); assert.equal(restored.voice.name, 'First American');
assert.equal(restored.selectVoice('unrelated voice'), false);

// Cancellation settles without an onend callback, and releases controls.
const cancel = h.examiner.speak('Question');
const cancelled = assert.rejects(cancel, { name: 'AbortError' });
h.examiner.cancel(); await cancelled; assert.equal(h.examiner.speaking, false);
const failed = h.examiner.speak('Question');
const rejected = assert.rejects(failed, /声音播放失败/);
h.spoken.at(-1).onerror(); await rejected; assert.equal(h.examiner.speaking, false);

const fresh = harness([]); fresh.synth.voices = [makeVoice('en-US')]; fresh.events.get('voiceschanged')();
assert.equal(fresh.examiner.locale, 'en-US', 'a new device initially chooses a supported accent');
console.log('PASS: two English accents, migration of the removed accent, no false accent fallback, delayed voice loading, saved voice choices, playback failure and cancellation.');

const profiles = harness([makeVoice('en-GB','Google UK English Male'),makeVoice('en-GB','Google UK English Female'),makeVoice('en-US','Microsoft David - English (United States)'),makeVoice('en-US','Microsoft Zira - English (United States)')]);
const four = new ExaminerVoice({synthesis:profiles.synth,Utterance:function(text){this.text=text;},storage:profiles.storage,requireProfile:true});
assert.equal(VOICE_PROFILES.length,4);
for (const profile of VOICE_PROFILES) {
 assert.equal(four.selectProfile(profile.id),true);
 const reading=four.speak('A question?'); const utterance=profiles.spoken.at(-1);
 assert.equal(voiceGender(utterance.voice),profile.gender); assert.equal(utterance.lang,profile.locale);
 utterance.onend();await reading;
}
const savedProfile=new ExaminerVoice({synthesis:profiles.synth,Utterance:function(){},storage:profiles.storage,requireProfile:true});
assert.equal(savedProfile.profile.id,'en-US-female');
profiles.synth.voices=[makeVoice('en-US','Microsoft David'),makeVoice('en-US','Unclassified English Voice')];
savedProfile.refresh();assert.equal(savedProfile.ready,false,'a missing female voice must not silently become male');
assert.equal(savedProfile.selectProfile('en-US-female'),false);
assert.equal(savedProfile.selectProfile('en-US-male'),true);
assert.equal(voiceGender(makeVoice('en-GB','Unclassified Voice')),null);
console.log('PASS: four locale/gender profiles, correct spoken voice, persisted profile, and truthful missing/unknown voice handling.');

// Voices hidden by the browser can use the Windows service with its actual
// gender metadata; a male option is never synthesized from a female voice.
const localCalls=[];let resolveLocal;
const localVoice = new ExaminerVoice({synthesis:null,Utterance:null,requireProfile:true,storage:{},localSpeech:{play(text,id,rate){localCalls.push({text,id,rate});return new Promise(resolve=>{resolveLocal=resolve;});},cancel(){}}});
localVoice.setLocalVoices([{id:'zira',name:'Microsoft Zira Desktop',lang:'en-US',gender:'female'}]);
assert.equal(localVoice.ready,true);assert.equal(localVoice.profile.id,'en-US-female');
assert.equal(localVoice.selectProfile('en-US-male'),false);
const localReading=localVoice.speak('What do you enjoy?');resolveLocal();await localReading;
assert.deepEqual(localCalls,[{text:'What do you enjoy?',id:'zira',rate:1}]);
const localSlower=localVoice.speak('A slower question.',{rate:.75});resolveLocal();await localSlower;
assert.equal(localCalls.at(-1).rate,.75);
const localCancel=localVoice.speak('Another question?');const cancellation=assert.rejects(localCancel,{name:'AbortError'});localVoice.cancel();await cancellation;resolveLocal();

let paused=0;const requests=[], localAudio=[];
const localPlayer=new LocalSpeechPlayer({fetchImpl:async(path,options)=>{requests.push({path,body:JSON.parse(options.body)});return{ok:true,json:async()=>({audio:toBase64(encodeWav([new Float32Array(1000)],24000))})};},createAudio:()=>{const audio={play(){queueMicrotask(()=>this.onended());return Promise.resolve();},pause(){paused++;}};localAudio.push(audio);return audio;}});
await localPlayer.play('Question?','zira');
assert.equal(requests[0].path,'/api/speech');assert.equal(requests[0].body.voice_id,'zira');assert.ok(paused>0);assert.equal(localPlayer.url,null);
await localPlayer.play('A slower question.','zira',.75);
assert.equal(localAudio.at(-1).playbackRate,.75);assert.equal(localAudio.at(-1).defaultPlaybackRate,.75);
console.log('PASS: local Windows female voice, no false male fallback, local audio playback, and cancellation/URL cleanup.');
