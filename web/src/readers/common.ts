import type { FileSource, ReadQuery, ReadResult } from '../file-reading-types';
import { anchorFor, delimitedRecords, persistIndex, streamIndex, textRecords } from './common-stream';
import { collect, readOffset, selection } from './common-query';

export const isWorkbook = (name: string) => /\.(?:xlsx|xlsm|xlsb|xls|ods)$/i.test(name);

export async function readCommon(source: FileSource, q: ReadQuery, signal?: AbortSignal, scope?: string): Promise<ReadResult> {
  signal?.throwIfAborted();
  if (isWorkbook(source.name)) return (await import('./common-excel')).readExcel(source,q,signal);
  const index = await streamIndex(source,scope);
  const oldSize = index.anchors.length, oldTotal = index.total;
  const table = /\.(?:tsv|csv)$/i.test(source.name);
  const records = table ? delimitedRecords : textRecords;
  const area = selection(q.region);
  if (!table && (area.left !== undefined || q.column)) throw new Error('文本位置请使用行号，如 17 或 17:24。');
  if (table && !index.header) {
    for await (const _header of records(source,index,index.anchors[0],signal)) break;
  }
  if (area.tail && index.lineCount === undefined) {
    for await (const _row of records(source,index,index.anchors.at(-1)!,signal)) { /* build suffix index */ }
  }
  if (area.tail) area.first = Math.max(1, (index.lineCount ?? 0) + 1 - (q.limit ?? 1));
  const fromOffset = anchorFor(index,Math.max(0,readOffset(q) - (q.query && !table ? 1 : 0)));
  const fromLine = anchorFor(index,area.first,true);
  const anchor = fromOffset.position > fromLine.position ? fromOffset : fromLine;
  const result = await collect(records(source,index,anchor,signal),q,area,source.path,{table,header:index.header});
  signal?.throwIfAborted();
  if (oldSize !== index.anchors.length || oldTotal !== index.total) await persistIndex(scope,source,index);
  return {...result, encoding:index.encoding, ...(index.lineCount === undefined ? {} : {totalRows:index.lineCount})};
}
