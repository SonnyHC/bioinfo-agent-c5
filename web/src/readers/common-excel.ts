import type { FileSource, ReadQuery, ReadResult } from '../file-reading-types';

let worker: Worker | undefined;
let counter = 0;
const pending = new Map<number, {resolve(value:ReadResult|null):void; reject(error:unknown):void}>();
const identities = new WeakMap<FileSource, string>();

function queryWorker(key: string, path: string, q: ReadQuery, bytes?: Uint8Array<ArrayBuffer>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!worker) {
    worker = new Worker(new URL('./common-workbook-worker.ts', import.meta.url), {type:'module'});
    worker.onmessage = event => {
      const {id, result, error} = event.data;
      const call = pending.get(id);
      if (error) call?.reject(new Error(error));
      else call?.resolve(result);
    };
    worker.onerror = event => {
      for (const call of pending.values()) call.reject(new Error(event.message || 'Excel 读取进程中断。'));
      worker?.terminate();
      worker = undefined;
    };
  }
  const active = worker;
  return new Promise<ReadResult|null>((resolve,reject) => {
    const id = ++counter;
    function finish() { pending.delete(id); signal?.removeEventListener('abort', abort); }
    function abort() {
      finish();
      reject(signal?.reason);
      if (!pending.size && worker === active) { active.terminate(); worker = undefined; }
    }
    pending.set(id,{resolve(result) { finish(); resolve(result); }, reject(error) { finish(); reject(error); }});
    signal?.addEventListener('abort',abort,{once:true});
    try { active.postMessage({id,key,path,q,bytes}, bytes ? [bytes.buffer] : []); }
    catch (error) { finish(); reject(error); }
  });
}

async function workbookBytes(source: FileSource, signal?: AbortSignal) {
  const buffer = new Uint8Array(source.size);
  for (let start = 0; start < source.size; start += 1024 * 1024) {
    signal?.throwIfAborted();
    const end = Math.min(source.size, start + 1024 * 1024);
    const part = await source.read(start,end);
    if (part.length !== end - start) throw new Error('工作簿字节不完整。');
    buffer.set(part,start);
  }
  return buffer;
}

export async function readExcel(source: FileSource, q: ReadQuery, signal?: AbortSignal): Promise<ReadResult> {
  let key = source.cacheKey;
  if (!key) {
    key = identities.get(source);
    if (!key) identities.set(source, key = crypto.randomUUID());
  }
  key = JSON.stringify([key,source.size]);
  signal?.throwIfAborted();
  if (typeof Worker !== 'undefined') {
    const cached = await queryWorker(key, source.path, q, undefined, signal);
    if (cached) return cached;
    const bytes = await workbookBytes(source,signal);
    return (await queryWorker(key,source.path,q,bytes,signal))!;
  }
  const {workbookQuery} = await import('./common-workbook');
  const page = await workbookQuery(key,undefined,source.path,q) ?? await workbookQuery(key,await workbookBytes(source,signal),source.path,q);
  signal?.throwIfAborted();
  return page!;
}
