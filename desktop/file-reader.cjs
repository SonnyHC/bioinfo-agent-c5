'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const {validId, validName} = require('./run-inputs.cjs');

function safeRelative(name) {
  if (typeof name !== 'string' || !name.split('/').every(part => part && part !== '.' && part !== '..' &&
    !/[\\\x00]/.test(part) && (process.platform !== 'win32' || validName(part)))) throw Error('文件相对路径无效。');
  return name;
}
async function regular(filename) {
  const info = await fs.lstat(filename);
  if (!info.isFile() || await fs.realpath(filename) !== filename) throw Error('本地文件已变更，请重新读取。');
  return info;
}
async function range(handle,start,end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > (await handle.stat()).size) throw Error('文件读取范围无效。');
  const bytes = Buffer.alloc(end-start);
  for(let used=0; used < bytes.length;) {
    const {bytesRead} = await handle.read(bytes,used,bytes.length-used,start+used);
    if (!bytesRead) throw Error('文件内容不完整。');
    used+=bytesRead;
  }
  return bytes;
}

function createFileReader(directory,runner) {
  const transfers = new Map(), requests = new Map();
  const initializing = (async()=>{
    await fs.mkdir(directory,{recursive:true,mode:0o700});
    const root=await fs.realpath(directory);
    const temp=path.join(root,'pending');
    await fs.rm(temp,{recursive:true,force:true});
    await fs.mkdir(temp,{mode:0o700});
    return root;
  })();
  async function base(id) {
    if(!validId(id)) throw Error('数据 ID 无效。');
    return path.join(await initializing,id);
  }
  async function filename(id,name) {
    return path.join(await base(id),'files',safeRelative(name));
  }
  async function begin(id,file) {
    if (!Number.isSafeInteger(file?.size) || file.size < 0) throw Error('文件大小无效。');
    const dest=await filename(id,file.path);
    try {
      if((await regular(dest)).size===file.size) return null;
      throw Error('缓存文件与本地资料库不一致。');
    } catch(e){if(e.code!=='ENOENT')throw e;}
    const token=randomUUID(), temp=path.join(await initializing,'pending',token);
    const handle=await fs.open(temp,'wx',0o600);
    transfers.set(token,{id,temp,dest,handle,size:file.size,offset:0});
    return token;
  }
  async function append(token,offset,bytes) {
    const s=transfers.get(token);
    if (!s || s.writing || s.finishing || offset!==s.offset || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length>1048576 || offset+bytes.length>s.size) throw Error('文件分块顺序或大小有误。');
    s.writing=s.handle.writeFile(bytes);
    try { await s.writing; s.offset+=bytes.length; }
    finally { s.writing=null; }
  }
  async function discard(token) {
    const s=transfers.get(token); if(!s)return;
    transfers.delete(token);
    await s.writing?.catch(()=>{});
    await s.handle.close().catch(()=>{});
    await fs.rm(s.temp,{force:true});
  }
  async function finish(token) {
    const s=transfers.get(token);
    if(!s || s.writing || s.finishing || s.offset!==s.size) throw Error('文件还未准备完成。');
    s.finishing=true;
    try {
      await s.handle.close();
      await fs.mkdir(path.dirname(s.dest),{recursive:true,mode:0o700});
      if(await fs.realpath(path.dirname(s.dest))!==path.dirname(s.dest)) throw Error('缓存路径已变更。');
      await fs.rename(s.temp,s.dest);
    } finally {await discard(token);}
  }
  async function resolved(id,name,member) {
    const original=await filename(id,name);
    await regular(original);
    if(!member)return original;
    const digest=createHash('sha256').update(JSON.stringify([name,member])).digest('hex');
    return path.join(await base(id),'members',digest,path.basename(safeRelative(member.replace(/^(?:\.\/)+/,''))));
  }
  async function task(id,request,fn) {
    if(!validId(request) || requests.has(request))throw Error('读取请求无效。');
    const controller=new AbortController();
    const work=Promise.resolve().then(()=>fn(controller.signal));
    requests.set(request,{id,controller,work});
    try {return await work;} finally {requests.delete(request);}
  }
  async function member(id,name,member,request) {
    return task(id,request,async signal=>{
      const dest=await resolved(id,name,member);
      try {return {size:(await regular(dest)).size};} catch(e){if(e.code!=='ENOENT')throw e;}
      await fs.mkdir(path.dirname(dest),{recursive:true,mode:0o700});
      const temp=path.join(await initializing,'pending',randomUUID());
      try{
        await require('./archive-reader.cjs').archive(await filename(id,name),{member},signal,temp);
        await fs.rename(temp,dest);
        return {size:(await regular(dest)).size};
      } finally {await fs.rm(temp,{force:true});}
    });
  }
  async function memberRange(id,name,member,start,end) {
    const dest=await resolved(id,name,member); await regular(dest);
    const handle=await fs.open(dest,'r');
    try{return await range(handle,start,end);}finally{await handle.close();}
  }
  async function query(id,name,kind,options,request) {
    return task(id,request,async signal=>{
      const dest=await resolved(id,name,options.member);
      await regular(dest);
      const q={...options};delete q.member;
      if(kind==='media')return require('./media-reader.cjs').readMedia(dest,q,signal,path.join(await base(id),'indexes','media'));
      if(kind==='bio')return require('./bio-reader.cjs').readBio(dest,q,signal);
      if(kind==='archive')return require('./archive-reader.cjs').archive(dest,q,signal);
      throw Error('文件读取方式无效。');
    });
  }
  async function artifactRange(chat,run,name,start,end) {
    const handle=await runner.openChatArtifact(chat,run,name);
    try{return await range(handle,start,end);}finally{await handle.close();}
  }
  async function remove(id) {
    const folder=await base(id);
    const active=[...requests.values()].filter(item=>item.id===id);
    for(const item of active)item.controller.abort();
    await Promise.allSettled(active.map(item=>item.work));
    await Promise.all([...transfers].filter(([,s])=>s.id===id).map(([key])=>discard(key)));
    await fs.rm(folder,{recursive:true,force:true});
  }
  async function reset(){for(const item of requests.values())item.controller.abort();await Promise.all([...transfers.keys()].map(discard));}
  return {begin,append,finish,discard,query,member,memberRange,remove,artifactRange,reset,
    cancel: async request=>{requests.get(request)?.controller.abort();},
    async copyInput(session,chat,id,entry) {
      const dest=await filename(id,entry.path);
      if((await regular(dest)).size!==entry.size)throw Error('输入文件大小已变更。');
      await runner.copyCachedInput(session,chat,entry.path,dest);
    }};
}
module.exports={createFileReader};
