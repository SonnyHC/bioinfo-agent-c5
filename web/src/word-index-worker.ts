import {buildWordIndex, type IndexCommand, type IndexReply} from './word-index';

// The OOXML parser requests the central directory and selected XML ranges. For
// binary DOC, keep the complete OLE buffer in this worker and transfer it in pieces.
const transferSize = 1024 * 1024;
let nextId = 0;
const waiting = new Map<number, (bytes:Uint8Array<ArrayBuffer>)=>void>();
const send = (reply: IndexReply) => self.postMessage(reply);

async function readRange(start:number,end:number):Promise<Uint8Array<ArrayBuffer>> {
  function part(from:number,to:number) {
    return new Promise<Uint8Array<ArrayBuffer>>(resolve => {
      const id = ++nextId;
      waiting.set(id,resolve);
      send({type:'read', id, start:from, end:to});
    });
  }
  if (end - start <= transferSize) return part(start,end);
  const result = new Uint8Array(end - start);
  for (let offset=start; offset<end; offset+=transferSize) {
    result.set(await part(offset,Math.min(end,offset+transferSize)),offset-start);
  }
  return result;
}

self.onmessage = async (event:MessageEvent<IndexCommand>) => {
  const message = event.data;
  if (message.type === 'bytes') {
    waiting.get(message.id)?.(message.bytes);
    waiting.delete(message.id);
    return;
  }
  try {
    const index = await buildWordIndex(message.name,{size:message.size,read:readRange});
    send({type:'index',index});
  } catch (error) {
    send({type:'error',message:error instanceof Error ? error.message : 'Word 后台读取失败。'});
  }
};
