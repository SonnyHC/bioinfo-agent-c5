import { iterateDatasetFiles,listDatasetFiles } from './data-import';
import { librarySource } from './file-source';
import type {DatasetFile} from './types';
import type {FileSource,ReadQuery,ReadResult,DesktopReader} from './file-reading-types';
import {readWordSource} from './word-document';

import {fileKind} from './file-format';
function bridge() {return typeof window==='undefined'?undefined:window.bioInfoBuddyDesktop?.reader;}

async function materialize(reader:DesktopReader,id:string,source:FileSource,signal?:AbortSignal) {
  signal?.throwIfAborted();
  const token=await reader.begin(id,{path:source.path,size:source.size});
  if(!token)return;
  try{
    for(let start=0; start<source.size; start+=1048576){
      signal?.throwIfAborted();
      await reader.append(token,start,await source.read(start,Math.min(source.size,start+1048576)));
    }
    signal?.throwIfAborted();
    await reader.finish(token);
  }catch(error){await reader.discard(token);throw error;}
}
export async function prepareLibraryFile(id:string,entry:DatasetFile,signal:AbortSignal){
  const reader=bridge();
  if(!reader)throw Error('请打开桌面工作台。');
  await materialize(reader,id,await librarySource(id,entry,signal),signal);
}
export async function findFiles(id:string,keyword:string,offset:number,limit=25,signal?:AbortSignal){
  const needle=keyword.trim().toLocaleLowerCase();
  const files:DatasetFile[]=[];
  for await(const f of iterateDatasetFiles(id)){
    signal?.throwIfAborted();
    if(f.index>=offset && f.path.toLocaleLowerCase().includes(needle)){
      if(files.length===limit)return {files,offset,nextOffset:f.index};
      files.push(f);
    }
  }
  return {files,offset,nextOffset:null};
}
async function selectFile(id:string,path?:string,index?:number) {
  if(path){
    for await(const f of iterateDatasetFiles(id))if(f.path===path){
      if(index!=null && f.index!==index)throw Error('文件路径与索引不匹配。');
      return f;
    }
    throw Error('未找到指定路径，可先按文件名查询清单。');
  }
  if(index!=null && (!Number.isSafeInteger(index)||index<0))throw Error('文件索引必须是非负整数。');
  const {files,total}=await listDatasetFiles(id,index??0,1);
  if(index==null && total!==1)throw Error('请选择文件路径或清单中的 fileIndex。');
  if(!files.length)throw Error('没有找到文件。');
  return files[0];
}
function isCompanion(selected:string,candidate:string){
  const parent=(name:string)=>name.slice(0,Math.max(0,name.lastIndexOf('/')));
  const dir=parent(selected), other=parent(candidate), base=candidate.split('/').at(-1)!;
  if(/\.(bam|cram|bcf|vcf(?:\.(?:gz|bgz|bgzf))?)$/i.test(selected)){
    return [selected+'.bai',selected+'.csi',selected+'.tbi',selected+'.crai',selected.replace(/\.(bam|cram)$/i,'.bai'),selected.replace(/\.cram$/i,'.crai')].includes(candidate);
  }
  if(!/\.(mtx(?:\.gz)?|h5)$/i.test(selected))return false;
  if(dir===other && /^(barcodes|features|genes)\.tsv(\.gz)?$/i.test(base))return true;
  return [dir,parent(dir)].some(root=>other===(root?root+'/':'')+'spatial') &&
    /^(tissue_positions(?:_list)?\.(csv|parquet)|scalefactors_json\.json)$/i.test(base);
}
async function nativeTask<T>(reader:DesktopReader,signal:AbortSignal|undefined,fn:(id:string)=>Promise<T>){
  signal?.throwIfAborted();
  const request=crypto.randomUUID();
  const abort=()=>{void reader.cancel(request).catch(()=>{});};
  signal?.addEventListener('abort',abort,{once:true});
  try{const result=await fn(request);signal?.throwIfAborted();return result;}
  finally{signal?.removeEventListener('abort',abort);}
}
interface Target {datasetId?:string;runId?:string;path?:string;fileIndex?:number}
async function resolveSource(target:Target,chat:string|undefined,signal?:AbortSignal){
  const reader=bridge();
  if(target.runId){
    if(target.datasetId || !target.path || !chat)throw Error('请从本次对话选择运行记录和输出文件路径。');
    const runner=typeof window!=='undefined'?window.bioInfoBuddyDesktop?.runner:undefined;
    const run=await runner?.get(target.runId);
    const artifact=run?.artifacts.find(item=>item.name===target.path);
    if(!reader || !run || run.conversationId!==chat || !artifact)throw Error('此对话中没有找到该运行产物。');
    const {name:path,size}=artifact;
    const source:FileSource={size,path,name:path.split('/').at(-1)!,cacheKey:JSON.stringify([run.id,path]),
      async read(a,b){return Uint8Array.from(await reader.artifactRange(chat,run.id,path,a,b));}};
    return {id:run.id,source,index:0};
  }
  if(!target.datasetId)throw Error('请提供数据 ID 或运行 ID。');
  const entry=await selectFile(target.datasetId,target.path,target.fileIndex);
  return {id:target.datasetId,source:await librarySource(target.datasetId,entry,signal),index:entry.index};
}
export async function readFileContent(target:Target,q:ReadQuery={},signal?:AbortSignal,chat?:string):Promise<ReadResult>{
  const {id,source:outer,index}=await resolveSource(target,chat,signal);
  let source=outer;
  const reader=bridge();
  if(q.member){
    if(!reader || fileKind(outer.name)!=='archive')throw Error('请在桌面端从压缩包清单中选择成员。');
    await materialize(reader,id,outer,signal);
    const member=q.member;
    const {size}=await nativeTask(reader,signal,req=>reader.member(id,outer.path,member,req));
    source={path:outer.path+'!/'+member,name:member.split('/').at(-1)!,size,cacheKey:JSON.stringify([id,outer.path,member]),
      async read(a,b){return Uint8Array.from(await reader.memberRange(id,outer.path,member,a,b));}};
  }
  if(/\.ppt$/i.test(source.name))return {text:'此文件是旧版 PowerPoint。请另存为 .pptx，即可按幻灯片和表格读取。',location:source.path,path:source.path,nextOffset:null};
  let kind=fileKind(source.name);
  if(kind==='common' && !/\.(xlsx?|xlsm|xlsb|csv|tsv|ods)$/i.test(source.name)){
    const bytes=await source.read(0,Math.min(512,source.size));
    const head=Array.from(bytes.subarray(0,8)).map(b=>b.toString(16).padStart(2,'0')).join('');
    const asText=new TextDecoder().decode(bytes.subarray(0,8));
    const signature=asText.startsWith('%PDF-')?'pdf':head.startsWith('89504e470d0a1a0a')?'png':
      head.startsWith('ffd8ff')?'jpg':asText.startsWith('GIF8')?'gif':head.startsWith('504b0304')?'zip':undefined;
    if(signature) {
      kind=fileKind('file.'+signature);
      q={...q,fileName:source.name+'.'+signature} as ReadQuery;
    }else if(!/^(fffe|feff)/.test(head) && bytes.length && bytes.filter(b=>b<9 || (b>13 && b<32)).length>bytes.length/6 &&
      !(bytes.length>=4 && [0,1].some(i=>bytes[i]===0 && bytes[i+2]===0))){
      return {path:source.path,location:source.path,text:'此二进制格式还没有内容读取器。',size:source.size,nextOffset:null};
    }
  }
  let result:ReadResult;
  if(kind==='word'){
    const page=await readWordSource(id,source,index,q,signal);
    result={...page,text:page.text || page.note || '',location:source.path+' · 正文位置 '+page.offset};
  }else if(kind==='common'){
    result=await (await import('./readers/common')).readCommon(source,q,signal,id);
  }else{
    if(!reader)throw Error('此格式在本机 Electron 桌面工作台中读取。');
    if(!q.member){
      await materialize(reader,id,source,signal);
      if(kind==='bio' && target.datasetId && /\.(mtx(?:\.gz)?|h5|bam|cram|bcf|vcf(?:\.(?:gz|bgz|bgzf))?)$/i.test(source.path)){
        for await(const f of iterateDatasetFiles(id))if(isCompanion(source.path,f.path))await prepareLibraryFile(id,f,signal??new AbortController().signal);
      }
    }
    result=await nativeTask(reader,signal,req=>reader.query(id,outer.path,kind,q,req));
  }
  if(!result.location.includes(source.path))result.location=source.path+' · '+result.location;
  return {...result,path:source.path,fileIndex:index,offset:result.offset??q.offset??0};
}
