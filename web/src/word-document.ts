import {listDatasetFiles} from './data-import';
import {librarySource} from './file-source';
import {getFileIndex,putFileIndex} from './storage';
import {isWordFile} from './word-content';
import type {IndexCommand,IndexReply,WordIndex} from './word-index';
import type {FileSource,ReadQuery} from './file-reading-types';

export {isWordFile} from './word-content';
export interface WordPage {
  path:string;fileIndex:number;offset:number;nextOffset:number|null;text:string;totalCharacters:number;
  paragraphCount:number;tableCount:number;note?:string;
}
const pageCharacters=4000;

function buildInBackground(source: FileSource, signal?: AbortSignal): Promise<WordIndex> {
  signal?.throwIfAborted();
  if (typeof Worker === 'undefined') return import('./word-index').then(reader => reader.buildWordIndex(source.name, source, signal));
  const worker = new Worker(new URL('./word-index-worker.ts',import.meta.url), {type:'module'});
  return new Promise<WordIndex>((resolve,reject) => {
    let active = true;
    function finish() {
      active = false;
      signal?.removeEventListener('abort', abort);
      worker.terminate();
    }
    function fail(error: unknown) { if (active) { finish(); reject(error); } }
    function abort() { fail(signal?.reason); }
    signal?.addEventListener('abort', abort, {once:true});
    worker.onerror = event => fail(new Error(event.message || 'Word 后台读取进程中断。'));
    worker.onmessageerror = () => fail(new Error('后台 Word 索引传输失败。'));
    worker.onmessage = async (event:MessageEvent<IndexReply>) => {
      const msg = event.data;
      if (!active) return;
      if (msg.type === 'error') return fail(new Error(msg.message));
      if (msg.type === 'index') { finish(); resolve(msg.index); return; }
      try {
        const range = await source.read(msg.start,msg.end);
        if (!active) return;
        if (range.byteLength !== msg.end-msg.start) throw new Error('本地 Word 文件读取不完整。');
        // FileSource may return a view over a caller-owned buffer.
        const bytes = Uint8Array.from(range);
        const reply: IndexCommand = {type:'bytes',id:msg.id,bytes};
        worker.postMessage(reply,[bytes.buffer]);
      } catch (error) { fail(error); }
    };
    const open: IndexCommand = {type:'open',name:source.name,size:source.size};
    try { worker.postMessage(open); } catch (error) { fail(error); }
  });
}

async function indexFor(datasetId:string,source:FileSource,signal?:AbortSignal){
  const key='word-v1:'+source.path;
  const existing=await getFileIndex<WordIndex>(datasetId,key);
  signal?.throwIfAborted();
  if(existing)return existing;
  const index=await buildInBackground(source,signal);
  signal?.throwIfAborted();
  await putFileIndex(datasetId,key,index);
  return index;
}
async function sliceText(blob:Blob,start:number,end:number){
  return new TextDecoder('utf-16le',{ignoreBOM:true}).decode(await blob.slice(start*2,end*2).arrayBuffer());
}
export async function readWordSource(id:string,source:FileSource,fileIndex:number,q:ReadQuery,signal?:AbortSignal):Promise<WordPage>{
  signal?.throwIfAborted();
  const {blob,paragraphCount,tableCount}=await indexFor(id,source,signal);
  signal?.throwIfAborted();
  const totalCharacters=blob.size/2;
  let offset=q.offset??0;
  if(!Number.isSafeInteger(offset)||offset<0||offset>totalCharacters)throw Error('正文位置已超出文档长度。');
  let missing=false;
  if(q.action==='search' && q.query){
    const phrase=q.query.toLocaleLowerCase();
    let hit=false;
    for(let start=offset;start<totalCharacters;start+=16384) {
      signal?.throwIfAborted();
      const chunk=await sliceText(blob,start,start+16384+phrase.length);
      const pos=chunk.toLocaleLowerCase().indexOf(phrase);
      if(pos>=0){offset=Math.max(offset,start+pos-120);hit=true;break;}
    }
    missing=!hit;
  }
  let text=missing?'':await sliceText(blob,offset,offset+pageCharacters+1);
  let nextOffset:number|null=null;
  if(text.length>pageCharacters){
    const line=text.lastIndexOf('\n',pageCharacters-1);
    let end=line>pageCharacters/2?line+1:pageCharacters;
    if(/[\uD800-\uDBFF]/.test(text[end-1]))end--;
    text=text.slice(0,end);nextOffset=offset+end;
  }
  signal?.throwIfAborted();
  return {path:source.path,fileIndex,offset,nextOffset,text,totalCharacters,paragraphCount,tableCount,
    ...(!text?{note:missing?'没有找到匹配的文字。':'文档中没有可读取的文字。扫描页或图片中的文字需要 OCR。'}:{})};
}
export async function readWordPage(id:string,fileIndex=0,offset=0,signal?:AbortSignal) {
  signal?.throwIfAborted();
  if(!Number.isSafeInteger(fileIndex)||fileIndex<0)throw Error('请选择清单中的 Word 文件。');
  const file=(await listDatasetFiles(id,fileIndex,1)).files[0];
  if(!file||!isWordFile(file.path))throw Error('请选择清单中的 .docx 或 .doc 文件。');
  return readWordSource(id,await librarySource(id,file,signal),fileIndex,{offset},signal);
}
