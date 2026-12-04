import type { StoredDataset } from './data-import';
import { fileChunk, FILE_CHUNK_BYTES, read } from './storage';
import type { DatasetFile } from './types';
import {wordSourceFromBlob,type WordSource} from './word-content';
import type {FileSource} from './file-reading-types';
// Read only the requested bytes. A document with embedded media may be much larger
// than its text. Older library records use a single file-backed Blob.
export function sourceForChunks(id: string, file: DatasetFile, signal?: AbortSignal): WordSource {
  let cachedPart: { index: number; blob: Blob } | undefined;
  return {
    size: file.size,
    async read(start, end) {
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > file.size) {
        throw new Error('文件的读取范围无效。');
      }
      const result = new Uint8Array(end - start);
      for (let position = start; position < end;) {
        signal?.throwIfAborted();
        const part = Math.floor(position / FILE_CHUNK_BYTES);
        const partStart = part * FILE_CHUNK_BYTES;
        if (cachedPart?.index !== part) {
          const blob = await fileChunk(id, file.index, part);
          if (blob.size !== Math.min(FILE_CHUNK_BYTES, file.size - partStart)) throw new Error('本地 文件不完整，请重新导入。');
          cachedPart = { index: part, blob };
        }
        const { blob } = cachedPart;
        const next = Math.min(end, partStart + blob.size);
        const buffer = await blob.slice(position - partStart, next - partStart).arrayBuffer();
        result.set(new Uint8Array(buffer), position - start);
        position = next;
      }
      return result;
    },
  };
}


export async function librarySource(id:string, file:DatasetFile, signal?:AbortSignal):Promise<FileSource> {
  const record=await read<StoredDataset>('datasets',id);
  const source='file' in record ? wordSourceFromBlob(record.file) : sourceForChunks(id,file,signal);
  return {...source,name:file.path.split('/').pop()!,path:file.path,cacheKey:JSON.stringify([id,file.index])};
}
