import { RecordingStore, toBase64 } from './audio.mjs';

const audioChunkSize = 2 * 1024 * 1024;

export async function stageCloudAudio(body, upload) {
  if (typeof body?.audio !== 'string' || body.audio.length < 3_000_000) return body;
  const uploadId = crypto.randomUUID();
  // Two MiB of raw audio fits below Vercel's request limit after Base64 encoding.
  const binary = atob(body.audio);
  const total = Math.ceil(binary.length / audioChunkSize);
  for (let index = 0; index < total; index++) {
    const chunk = btoa(binary.slice(index * audioChunkSize, (index + 1) * audioChunkSize));
    await upload('/api/recordings/upload-part', {upload_id:uploadId, part_number:index, total, chunk});
  }
  const { audio, ...meta } = body;
  return { ...meta, audio_upload: uploadId };
}

export async function request(path, body) {
  const response = await fetch(path, body === undefined ? { cache:'no-store' } : {
    method:'POST', headers:{'Content-Type':'application/json','X-Practice-Client':'1'}, body:JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || '请求失败，请重试。'),{status:response.status});
  return result;
}

class AccountRecordings {
  constructor(account) {
    this.account = account;
    this.cache = new RecordingStore(globalThis.indexedDB, 'ielts-account-recordings-'+account.user.id);
    this.queue = Promise.resolve();
  }
  async upload(clip) {
    let body = {
      session_id:clip.sessionId, clip_id:clip.clipId, audio:toBase64(await clip.blob.arrayBuffer()),
      question:clip.question, part:clip.part,
    };
    if (this.account.cloud) body = await stageCloudAudio(body, this.account.request.bind(this.account));
    await this.account.request('/api/recordings',body);
    const current = await this.cache.transaction('readonly',s=>s.get(clip.id));
    if (current?.savedAt===clip.savedAt) {
      current.pendingUpload=false;
      await this.cache.transaction('readwrite',s=>s.put(current));
    }
  }
  async save(sessionId,clipId,blob,metadata={}) {
    const clip={id:JSON.stringify([sessionId,clipId]),sessionId,clipId,blob,...metadata,savedAt:Date.now(),pendingUpload:true};
    await this.cache.transaction('readwrite',s=>s.put(clip));
    const task=this.queue.catch(()=>{}).then(()=>this.upload(clip));
    this.queue=task;return task;
  }
  async forSession(sid) {
    const local=await this.cache.forSession(sid);
    try {
      const {clips}=await this.account.request('/api/recordings?session_id='+encodeURIComponent(sid));
      const result=new Map(local.map(c=>[c.clipId,c]));
      for (const clip of clips) {
        if (result.get(clip.clipId)?.pendingUpload) continue;
        const path = '/api/recordings/'+encodeURIComponent(sid)+'/'+encodeURIComponent(clip.clipId);
        const response=await fetch(path,{cache:'no-store'});
        if (!response.ok) throw new Error('录音读取失败，请重试。');
        const pieces = [await response.blob()];
        const length = Number(response.headers.get('X-Recording-Length'));
        for (let offset = pieces[0].size; offset < length;) {
          const next = await fetch(path+'?offset='+offset, {cache:'no-store'});
          if (!next.ok || Number(next.headers.get('X-Recording-Length')) !== length) throw new Error('录音读取失败，请重试。');
          const piece = await next.blob();
          if (!piece.size || offset + piece.size > length) throw new Error('录音数据不完整，请重试。');
          pieces.push(piece);
          offset += piece.size;
        }
        const value={...clip,id:JSON.stringify([sid,clip.clipId]),blob:new Blob(pieces,{type:'audio/wav'})};
        result.set(clip.clipId,value);
        await this.cache.transaction('readwrite',s=>s.put(value));
      }
      return [...result.values()].sort((a,b)=>a.savedAt-b.savedAt);
    } catch(error) { if(local.length) return local; throw error; }
  }
  async flush() {
    await this.queue.catch(()=>{});
    const clips=await this.cache.transaction('readonly',s=>s.getAll());
    for(const clip of clips.filter(c=>c.pendingUpload)) await this.upload(clip);
  }
  async clear() {
    await this.flush();await this.account.flush();
    await this.account.request('/api/history/clear',{});await this.cache.clear();
  }
  removeSessions(ids) { return this.cache.removeSessions(ids); }
}

export class Account {
  constructor(user, cloud = false) {
    this.user=user;this.history=[];this.unsaved=new Map();this.queue=Promise.resolve();
    this.cloud = cloud;
    this.recordings=new AccountRecordings(this);
  }
  async request(path,body) {
    try {return await request(path,body);}
    catch(error) {if(error.status===401) window.location.replace('/');throw error;}
  }
  saveRecord(record) {
    this.unsaved.set(record.id,record);
    this.queue=this.queue.catch(()=>{}).then(async()=>{
      await this.request('/api/history',{record});
      if(this.unsaved.get(record.id)===record)this.unsaved.delete(record.id);
    });
    this.queue.catch(()=>this.onError?.('练习记录暂未同步，请检查连接。'));
  }
  async flush() {
    await this.queue.catch(()=>{});
    for(const record of this.unsaved.values()) await this.request('/api/history',{record});
    this.unsaved.clear();
  }
  async load() {
    await this.recordings.flush();
    this.history = [];
    let offset = 0;
    do {
      const {records, next_offset} = await this.request('/api/history?offset='+offset);
      this.history.push(...records);
      offset = next_offset;
    } while (Number.isInteger(offset));
  }
  async importLocal() {
    const rows=JSON.parse(localStorage.getItem('speakwell-history')||'[]');
    const legacy=new RecordingStore();
    for(const row of rows) {
      await this.request('/api/history',{record:row});
      for(const clip of await legacy.forSession(row.id)) await this.recordings.save(row.id,clip.clipId,clip.blob,clip);
      if(row.part2_result) {
        for(const clip of await legacy.forSession(row.part2_result.id))await this.recordings.save(row.part2_result.id,clip.clipId,clip.blob,clip);
      }
    }
    localStorage.setItem('speakwell-legacy-imported',this.user.id);
    window.location.reload();
  }
  async logout() {
    await this.recordings.flush();await this.flush();
    await this.request('/api/auth/logout',{});
    window.location.replace('/');
  }
}
