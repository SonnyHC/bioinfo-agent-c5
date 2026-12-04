import type { WordContent, WordSource } from './word-content';

export interface WordIndex {blob:Blob; paragraphCount:number; tableCount:number}

// Fixed-width UTF-16 makes any saved character offset seekable in a disk-backed Blob.
function indexText(content:WordContent):WordIndex {
  const parts:Uint16Array<ArrayBuffer>[]=[];
  let buffer=new Uint16Array(16_384), used=0, sections=0, paragraphCount=0, tableCount=0;
  function append(text:string) {
    for(let i=0;i<text.length;i++){
      buffer[used++]=text.charCodeAt(i);
      if(used===buffer.length){parts.push(buffer);buffer=new Uint16Array(16_384);used=0;}
    }
  }
  for(const block of content.blocks){
    if(block.kind==='paragraph'){
      if(!block.text.trim())continue;
      if(sections++)append('\n\n');
      paragraphCount++;append(block.text);
    }else{
      tableCount++;
      if(!block.rows.some(row=>row.some(value=>value.trim())))continue;
      if(sections++)append('\n\n');
      append('表格 '+tableCount);
      for(const row of block.rows) {
        append('\n');append(row.map(cell=>/["\t\r\n]/.test(cell)?'"'+cell.replaceAll('"','""')+'"':cell).join('\t'));
      }
    }
  }
  if(used)parts.push(buffer.subarray(0,used));
  return {blob:new Blob(parts),paragraphCount,tableCount};
}

export async function buildWordIndex(name: string, source: WordSource, signal?: AbortSignal): Promise<WordIndex> {
  signal?.throwIfAborted();
  const parse = /\.docx$/i.test(name) ? (await import('./word-docx')).readDocx : (await import('./word-legacy')).readLegacyWord;
  const content = await parse(source,signal);
  signal?.throwIfAborted();
  return indexText(content);
}

export type IndexCommand =
  | { type:'open'; name:string; size:number }
  | { type:'bytes'; id:number; bytes:Uint8Array<ArrayBuffer> };

export type IndexReply =
  | { type:'read'; id:number; start:number; end:number }
  | { type:'index'; index:WordIndex }
  | { type:'error'; message:string };
