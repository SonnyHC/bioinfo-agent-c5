import type { Dataset, DatasetFile, ImportProgress } from './types';

// User files and outputs are scoped to this browser origin, never a server home.
const DATABASE = 'bioinfobuddy-browser-v1';
const STORES = ['datasets', 'plans', 'runs', 'chats', 'skills'] as const;
export type Store = typeof STORES[number];
type FileStore = 'datasetFiles' | 'datasetChunks' | 'fileIndexes' | 'chatList';
export const FILE_CHUNK_BYTES = 1024 * 1024;
let opening: Promise<IDBDatabase> | undefined;

function database() {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 4);
    let blocked = false;
    request.onupgradeneeded = () => {
      for (const name of STORES) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: 'id' });
      }
      if (!request.result.objectStoreNames.contains('chatList')) {
        const summaries = request.result.createObjectStore('chatList',{keyPath:'id'});
        const cursor = request.transaction!.objectStore('chats').openCursor();
        cursor.onsuccess = () => {
          const item = cursor.result;
          if (item) { const {id,title,createdAt} = item.value; summaries.put({id,title,createdAt}); item.continue(); }
        };
      }
      for (const name of ['datasetFiles','datasetChunks','fileIndexes']) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
      }
    };
    request.onsuccess = () => {
      if (blocked) { request.result.close(); return; }
      request.result.onversionchange = () => { request.result.close(); opening = undefined; };
      resolve(request.result);
    };
    request.onerror = () => {
      if (!blocked) opening = undefined;
      reject(new Error('浏览器存储不可用，请允许此网站保存数据。'));
    };
    request.onblocked = () => {
      blocked = true;
      opening = undefined;
      reject(new Error('请关闭此网站的其他旧标签页后重试。'));
    };
  });
  return opening;
}

async function operation<T>(store: Store | FileStore, mode: IDBTransactionMode, action: (table: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const request = action(transaction.objectStore(store));
    // Resolve on durable transaction completion, not merely request success.
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(new Error(transaction.error?.name === 'QuotaExceededError'
      ? '浏览器存储空间不足，请导出结果并清理不需要的网站数据。' : '本地保存失败，请检查浏览器存储设置。'));
    transaction.onerror = () => { /* onabort owns rejection */ };
  });
}

export async function save<T extends { id: string }>(store: Store, value: T): Promise<T> {
  if (store === 'chats') {
    const db = await database();
    await new Promise<void>((resolve,reject) => {
      const tx=db.transaction(['chats','chatList'],'readwrite');
      const chat=value as T & {title?:string; createdAt?:string};
      tx.objectStore('chats').put(chat);
      tx.objectStore('chatList').put({id:chat.id,title:chat.title,createdAt:chat.createdAt});
      tx.oncomplete=()=>resolve(); tx.onabort=()=>reject(tx.error);
    });
  } else await operation(store, 'readwrite', table => table.put(value));
  return value;
}
export async function read<T>(store: Store, id: string): Promise<T> {
  const value = await operation<T | undefined>(store, 'readonly', table => table.get(id));
  if (!value) throw new Error('此浏览器中找不到这条记录。');
  return value;
}
export async function list<T extends { createdAt: string }>(store: Store | 'chatList'): Promise<T[]> {
  const values = await operation<T[]>(store, 'readonly', table => table.getAll());
  return values.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function remove(store: Store, id: string): Promise<void> {
  if (store === 'datasets') {
    const db = await database();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['datasets', 'datasetFiles', 'datasetChunks', 'fileIndexes'], 'readwrite');
      tx.objectStore('datasets').delete(id);
      const children = IDBKeyRange.bound([id], [id, []]);
      tx.objectStore('fileIndexes').delete(children);
      tx.objectStore('datasetFiles').delete(children);
      tx.objectStore('datasetChunks').delete(children);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error('数据删除失败。'));
    });
    await (typeof window === 'undefined' ? undefined : window.bioInfoBuddyDesktop?.reader?.remove(id));
    return;
  }
  if(store==='chats') await operation('chatList','readwrite',table=>table.delete(id));
  await operation(store, 'readwrite', table => table.delete(id));
}

export async function saveDatasetFiles(dataset: Dataset, files: readonly File[], manifest: DatasetFile[],
  signal?: AbortSignal, onProgress?: (progress: ImportProgress) => void): Promise<void> {
  const db = await database();
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // A single transaction publishes the manifest, all bytes and the dataset together.
    // Queue one Blob slice at a time; the store can write file-backed input directly to disk.
    const tx = db.transaction(['datasets', 'datasetFiles', 'datasetChunks'], 'readwrite');
    const entries = tx.objectStore('datasetFiles');
    const chunks = tx.objectStore('datasetChunks');
    let loadedBytes = 0;
    let failure: unknown;
    function report(completedFiles: number) {
      onProgress?.({ loadedBytes, totalBytes: dataset.bytes, completedFiles, totalFiles: files.length });
    }
    function* writes(): Generator<IDBRequest<IDBValidKey>> {
      report(0);
      for (const entry of manifest) {
        yield entries.add(entry, [dataset.id, entry.index]);
        const file = files[entry.index];
        for (let offset = 0; offset < file.size; offset += FILE_CHUNK_BYTES) {
          const chunk = file.slice(offset, offset + FILE_CHUNK_BYTES);
          yield chunks.add(chunk, [dataset.id, entry.index, offset / FILE_CHUNK_BYTES]);
          loadedBytes += chunk.size;
          if (offset + chunk.size < file.size) report(entry.index);
        }
        report(entry.index + 1);
      }
      yield tx.objectStore('datasets').add(dataset);
    }
    const work = writes();
    const abort = () => tx.abort();
    function advance() {
      try {
        signal?.throwIfAborted();
        const request = work.next();
        if (!request.done) request.value.onsuccess = advance;
      } catch (reason) {
        failure = reason;
        try { tx.abort(); } catch { /* already aborted by the signal */ }
      }
    }
    tx.oncomplete = () => { signal?.removeEventListener('abort', abort); resolve(); };
    tx.onabort = () => {
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason ?? failure ?? (tx.error?.name === 'QuotaExceededError'
        ? new Error('设备可用存储空间不足，释放空间后可以重新导入。')
        : tx.error ?? new Error('数据保存失败。')));
    };
    signal?.addEventListener('abort', abort, {once:true});
    advance();
  });
}

export async function fileManifestPage(id: string, offset: number, limit: number): Promise<DatasetFile[]> {
  const range = IDBKeyRange.bound([id, offset], [id, []]);
  return operation('datasetFiles', 'readonly', store => store.getAll(range, limit));
}

export async function fileChunk(id: string, index: number, part: number): Promise<Blob> {
  const value = await operation<Blob | undefined>('datasetChunks', 'readonly', store => store.get([id, index, part]));
  if (!value) throw new Error('本地文件缺少数据块，请重新导入原文件。');
  return value;
}

// Keep migrations and user edits in one transaction, including across tabs.
// The callback is synchronous so IndexedDB keeps the readwrite transaction open.
export async function updateAll<T extends { id: string }>(store: Store, update: (values: T[]) => T[]): Promise<T[]> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, 'readwrite');
    const table = transaction.objectStore(store);
    const request = table.getAll() as IDBRequest<T[]>;
    let result: T[] = [];
    let failure: unknown;
    request.onsuccess = () => {
      try {
        const previous = new Map(request.result.map(value => [value.id, value]));
        result = update(request.result);
        const retained = new Set(result.map(value => value.id));
        for (const value of result) table.put(value);
        for (const id of previous.keys()) if (!retained.has(id)) table.delete(id);
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(failure ?? new Error(transaction.error?.name === 'QuotaExceededError'
      ? '浏览器存储空间不足，请导出结果并清理不需要的网站数据。' : '本地保存失败，请检查浏览器存储设置。'));
    transaction.onerror = () => { /* onabort owns rejection */ };
  });
}

export async function getFileIndex<T>(id:string,key:string):Promise<T | undefined> {
  return operation('fileIndexes','readonly',store=>store.get([id,key]));
}
export async function putFileIndex(id:string,key:string,value:unknown) {
  await operation('fileIndexes','readwrite',store=>store.put(value,[id,key]));
}
