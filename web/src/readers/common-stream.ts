import type { FileSource } from '../file-reading-types';
import {getFileIndex, putFileIndex} from '../storage';

const blockSize = 64 * 1024;
export const fragmentSize = 3000;

export interface RowAnchor {
  position: number; // Opaque pagination offset: one per text fragment or CSV record.
  line: number; // Physical line for text, logical record for CSV.
  byte: number;
}
export interface StreamIndex {
  encoding: string;
  anchors: RowAnchor[];
  header?: string[];
  delimiter?: string;
  total?: number;
  lineCount?: number;
}
export interface SourceRecord {
  position: number;
  line: number;
  part: number;
  cells: string[];
}

const localIndexes = new Map<string, StreamIndex>();
const objectIndexes = new WeakMap<FileSource, StreamIndex>();

async function detectEncoding(source: FileSource) {
  const sample = await source.read(0, Math.min(source.size, 8192));
  if (sample[0] === 0xff && sample[1] === 0xfe) return 'utf-16le';
  if (sample[0] === 0xfe && sample[1] === 0xff) return 'utf-16be';
  if (sample.length >= 4 && sample[0] === 0 && sample[2] === 0 && sample[1] && sample[3]) return 'utf-16be';
  if (sample.length >= 4 && sample[1] === 0 && sample[3] === 0 && sample[0] && sample[2]) return 'utf-16le';
  if (sample.some(byte => byte === 0)) throw new Error('文件含二进制字节，请选择适用的格式读取器。');
  // Allow a final UTF-8 codepoint to continue in the following sample. GB18030
  // covers the common Simplified Chinese Excel CSV exports, including GBK.
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: sample.length < source.size });
    return 'utf-8';
  } catch {
    try {
      new TextDecoder('gb18030', { fatal: true }).decode(sample, { stream: sample.length < source.size });
      return 'gb18030';
    } catch { return 'windows-1252'; }
  }
}

function indexKey(source: FileSource) {
  return 'text-rows-v1:' + JSON.stringify([source.cacheKey,source.size]);
}
export async function streamIndex(source: FileSource, scope?: string): Promise<StreamIndex> {
  const key = source.cacheKey && JSON.stringify([source.cacheKey, source.size]);
  const existing = key ? localIndexes.get(key) : objectIndexes.get(source);
  if (existing) return existing;
  const stored = scope && key && typeof indexedDB !== 'undefined'
    ? await getFileIndex<StreamIndex>(scope,indexKey(source)).catch(() => undefined) : undefined;
  const index: StreamIndex = stored || {encoding:await detectEncoding(source), anchors:[{ position:0, line:1, byte:0 }]};
  if (key) {
    localIndexes.set(key, index);
    if (localIndexes.size > 32) localIndexes.delete(localIndexes.keys().next().value!);
  } else objectIndexes.set(source, index);
  return index;
}

export async function persistIndex(scope:string|undefined, source:FileSource, index:StreamIndex) {
  if (scope && source.cacheKey && typeof indexedDB !== 'undefined') {
    // Header data is always available at byte 0. Persist only the sparse seek
    // positions, keeping wide table contents out of the index.
    const {encoding, delimiter, anchors, total, lineCount} = index;
    await putFileIndex(scope,indexKey(source),{encoding, delimiter, anchors, total, lineCount}).catch(() => {});
  }
}

interface PhysicalPiece { value: string; endsLine: boolean; nextByte: number }

// Split on encoded CR/LF bytes to get exact resume addresses, while streaming
// multibyte text across chunk boundaries. UTF-16 is scanned by code unit.
async function* physicalPieces(source: FileSource, encoding: string, start: number, signal?: AbortSignal): AsyncGenerator<PhysicalPiece> {
  const decoder = new TextDecoder(encoding, {fatal:true, ignoreBOM:start !== 0});
  const width = encoding.startsWith('utf-16') ? 2 : 1;
  const low = encoding === 'utf-16be' ? 1 : 0;
  let open = false;
  for (let pos = start; pos < source.size;) {
    signal?.throwIfAborted();
    const bytes = await source.read(pos, Math.min(source.size, pos + blockSize));
    if (!bytes.length) throw new Error('读取文件时数据提前结束。');
    const codeAt = (i: number) => width === 1 || bytes[i + 1 - low] === 0 ? bytes[i + low] : -1;
    let from = 0, cross = 0;
    for (let i = 0; i + width <= bytes.length; i += width) {
      const code = codeAt(i);
      if (code !== 10 && code !== 13) continue;
      const value = decoder.decode(bytes.subarray(from, i), {stream:true});
      if (code === 13) {
        if (i + 2 * width <= bytes.length && codeAt(i + width) === 10) i += width;
        else if (i + width === bytes.length && pos + bytes.length + width <= source.size) {
          const next = await source.read(pos + bytes.length, pos + bytes.length + width);
          if (next[low] === 10 && (width === 1 || next[1 - low] === 0)) cross = width;
        }
      }
      from = i + width;
      yield {value, endsLine:true, nextByte:pos + from + cross};
      open = false;
    }
    if (from < bytes.length) {
      yield {value:decoder.decode(bytes.subarray(from), {stream:true}), endsLine:false, nextByte:pos + bytes.length};
      open = true;
    }
    pos += bytes.length + cross;
  }
  const final = decoder.decode();
  if (open || final) yield {value:final, endsLine:true, nextByte:source.size};
}

function remember(index: StreamIndex, position: number, line: number, byte: number) {
  const last = index.anchors.at(-1)!;
  if (position - last.position >= 128 || byte - last.byte >= blockSize * 16) index.anchors.push({position,line,byte});
}

export function anchorFor(index: StreamIndex, target: number, byLine = false) {
  const key = byLine ? 'line' : 'position';
  let left = 0, right = index.anchors.length - 1;
  while (left < right) {
    const mid = Math.ceil((left + right) / 2);
    if (index.anchors[mid][key] <= target) left = mid;
    else right = mid - 1;
  }
  return index.anchors[left];
}

export async function* textRecords(source: FileSource, index: StreamIndex, anchor: RowAnchor, signal?: AbortSignal) {
  let {position, line} = anchor;
  let buffer = '', part = 0;
  for await (const piece of physicalPieces(source, index.encoding, anchor.byte, signal)) {
    buffer += piece.value;
    while (buffer.length > fragmentSize) {
      let cut = fragmentSize;
      if (buffer.charCodeAt(cut - 1) >= 0xd800 && buffer.charCodeAt(cut - 1) <= 0xdbff) cut--;
      yield {position:position++, line, part:part++, cells:[buffer.slice(0,cut)]};
      buffer = buffer.slice(cut);
    }
    if (piece.endsLine) {
      yield {position:position++, line:line++, part, cells:[buffer]};
      part = 0;
      buffer = '';
      remember(index, position, line, piece.nextByte);
    }
  }
  index.total = position;
  index.lineCount = line - 1;
}

async function delimiterFor(source: FileSource, index: StreamIndex, signal?: AbortSignal) {
  if (index.delimiter) return index.delimiter;
  if (/\.tsv$/i.test(source.name)) return index.delimiter = '\t';
  // Quoted field separators do not contribute to delimiter detection.
  const counts = new Map([[',', 0], ['\t', 0], [';', 0]]);
  let quoted = false;
  for await (const piece of physicalPieces(source, index.encoding, 0, signal)) {
    for (const ch of piece.value) {
      if (ch === '"') quoted = !quoted;
      else if (!quoted && counts.has(ch)) counts.set(ch, counts.get(ch)! + 1);
    }
    if (piece.endsLine && !quoted || piece.nextByte >= blockSize) break;
  }
  return index.delimiter = [...counts].sort((a,b) => b[1] - a[1])[0][0];
}

export async function* delimitedRecords(source: FileSource, index: StreamIndex, anchor: RowAnchor, signal?: AbortSignal) {
  let {position, line} = anchor;
  const delimiter = await delimiterFor(source, index, signal);
  let cells: string[] = [], value = '';
  let quoted = false, pendingQuote = false;
  for await (const piece of physicalPieces(source, index.encoding, anchor.byte, signal)) {
    for (const ch of piece.value) {
      if (pendingQuote) {
        pendingQuote = false;
        if (ch === '"') { value += '"'; continue; }
        quoted = false;
      }
      if (quoted) {
        if (ch === '"') pendingQuote = true;
        else value += ch;
      } else if (ch === delimiter) {
        cells.push(value);
        value = '';
      } else if (ch === '"' && !value) {
        quoted = true;
      } else value += ch;
    }
    if (!piece.endsLine) continue;
    if (pendingQuote) { pendingQuote = false; quoted = false; }
    if (quoted) { value += '\n'; continue; }
    cells.push(value);
    if (position === 0) index.header = cells;
    yield {position:position++, line:line++, part:0, cells};
    remember(index, position, line, piece.nextByte);
    cells = [];
    value = '';
  }
  if (quoted) throw new Error('分隔表最后一个带引号的单元格缺少结束引号。可按纯文本检查原文件。');
  index.total = position;
  index.lineCount = line - 1;
}
