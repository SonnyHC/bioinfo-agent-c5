import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {zipSync,strToU8} from 'fflate';
import {createFileReader} from '../desktop/file-reader.cjs';

test('the native reading cache publishes complete files, reads just the requested archive member, and releases it on removal',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'bio-reader-cache-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cache=createFileReader(root,{});
  const id=randomUUID(), key='实验包.zip', name='./data/counts.csv';
  const csv=strToU8('编号,数值\nA21,17.82');
  const zip=zipSync({[name]:csv,'data/other.txt':strToU8('其他')});
  const entry={path:key,size:zip.byteLength};
  await assert.rejects(cache.begin(id,{path:'../invalid',size:1}),/路径/);
  const first=await cache.begin(id,entry);
  await cache.append(first,0,zip.subarray(0,10));await assert.rejects(cache.finish(first),/完成/);
  await cache.discard(first);
  const upload=await cache.begin(id,entry);await cache.append(upload,0,zip);await cache.finish(upload);
  assert.equal(await cache.begin(id,entry),null);
  const selected=await cache.query(id,key,'archive',{query:'counts'},randomUUID());
  assert.deepEqual(selected.members.map(f=>f.path),[name]);
  assert.equal((await cache.member(id,key,name,randomUUID())).size,csv.length);
  assert.deepEqual(Uint8Array.from(await cache.memberRange(id,key,name,0,csv.length)),csv);
  await cache.remove(id);
  await assert.rejects(cache.memberRange(id,key,name,0,1));
});

test('reusing a cached dataset for two real scripts keeps each run isolated',async t=>{
  const {createRunner}=await import('../desktop/runner.cjs');
  const {discoverEnvironments}=await import('../desktop/runner-environments.cjs');
  const runtimes=await discoverEnvironments();
  const runtime=runtimes.find(r=>r.language==='python');
  if(!runtime)return t.skip('requires a local Python');
  const root=await mkdtemp(path.join(tmpdir(),'bio-reader-scripts-'));
  const runner=createRunner(path.join(root,'runs'),async()=>[runtime]);
  t.after(async()=>{await runner.close();await rm(root,{recursive:true,force:true});});
  const cache=createFileReader(path.join(root,'cache'),runner), dataset=randomUUID(), chat=randomUUID();
  const name=process.platform==='win32'?'input/marker.csv':'input/marker?.csv';
  const initial=Buffer.from('sample,value\nA,72.381\n');
  const entry={path:name,size:initial.length}, token=await cache.begin(dataset,entry);
  await cache.append(token,0,initial);await cache.finish(token);
  const script={name:'check.py',content:'from pathlib import Path\np = Path('+JSON.stringify(name)+')\nPath("output.csv").write_bytes(p.read_bytes())\np.write_text("changed")\n'};
  for(let n=0;n<2;n++){
    const session=await runner.beginInputs(chat);
    await cache.copyInput(session,chat,dataset,entry);
    let run=await runner.start({conversationId:chat,environmentId:runtime.id,script,inputSession:session});
    for(let i=0;i<100 && run.status==='running';i++){
      await new Promise(resolve=>setTimeout(resolve,40));
      run=await runner.get(run.id);
    }
    assert.equal(run.status,'completed',run.stderr);
    const bytes=await cache.artifactRange(chat,run.id,'output.csv',0,initial.length);
    assert.deepEqual(bytes,initial);
    await assert.rejects(cache.artifactRange(randomUUID(),run.id,'output.csv',0,1),/对话/);
  }
});
