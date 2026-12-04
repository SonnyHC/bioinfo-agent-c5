import { SaxesParser } from 'saxes';
import { createZipDecoder } from '../../desktop/office-inflate.mjs';
import type { WordSource } from './word-content';

interface Entry {
  flags: number; method: number; crc: number; compressed: number; size: number; offset: number;
}

function damaged(): never { throw new Error('DOCX 文件结构无效，请在 Word 中打开并重新保存。'); }
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

async function readRange(source: WordSource, start: number, length: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (start < 0 || length < 0 || start + length > source.size) damaged();
  const bytes = await source.read(start, start + length);
  signal?.throwIfAborted();
  if (bytes.length !== length) damaged();
  return bytes;
}

async function findDirectory(source: WordSource, signal?: AbortSignal) {
  if (source.size < 22) damaged();
  let start = source.size - 22;
  let tail = viewOf(await readRange(source, start, 22, signal));
  let end = 0;
  if (tail.getUint32(0, true) !== 0x06054b50 || tail.getUint16(20, true) !== 0) {
    start = Math.max(0, source.size - 65557);
    tail = viewOf(await readRange(source, start, source.size - start, signal));
    end = tail.byteLength - 22;
    while (end >= 0 && (tail.getUint32(end, true) !== 0x06054b50 || end + 22 + tail.getUint16(end + 20, true) !== tail.byteLength)) end--;
    if (end < 0) damaged();
  }
  const count = tail.getUint16(end + 10, true);
  const size = tail.getUint32(end + 12, true);
  const offset = tail.getUint32(end + 16, true);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw new Error('此 DOCX 使用 ZIP64 容器，当前正文解析器仅支持标准 ZIP 容器。');
  if (tail.getUint32(end + 4, true) !== 0 || tail.getUint16(end + 8, true) !== count || offset + size !== start + end) damaged();
  if (size > 16 * 1024 * 1024) throw new Error('DOCX 的 ZIP 文件目录超过 16 MiB，请将正文另存成单独的 Word 文档。');
  return { count, size, offset };
}

export async function openDocxParts(source: WordSource, signal?: AbortSignal) {
  const signature = await readRange(source, 0, Math.min(8, source.size), signal);
  if (signature.length === 8 && viewOf(signature).getUint32(0) === 0xd0cf11e0 && viewOf(signature).getUint32(4) === 0xa1b11ae1) {
    throw new Error('该文件使用了加密 Office 容器或旧版 Word 二进制格式。请另存为未加密的 .docx 后再读取。');
  }
  const directory = await findDirectory(source, signal);
  const bytes = await readRange(source, directory.offset, directory.size, signal);
  const view = viewOf(bytes);
  const names = new TextDecoder();
  let cursor = 0;
  const entries = new Map<string, Entry>();
  for (let i = 0; i < directory.count; i++) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) damaged();
    const nameEnd = cursor + 46 + view.getUint16(cursor + 28, true);
    const next = nameEnd + view.getUint16(cursor + 30, true) + view.getUint16(cursor + 32, true);
    if (next > bytes.length || view.getUint16(cursor + 34, true) !== 0) damaged();
    const name = names.decode(bytes.subarray(cursor + 46, nameEnd));
    if (entries.has(name)) damaged();
    entries.set(name, {
      flags: view.getUint16(cursor + 8, true), method: view.getUint16(cursor + 10, true), crc: view.getUint32(cursor + 16, true),
      compressed: view.getUint32(cursor + 20, true), size: view.getUint32(cursor + 24, true), offset: view.getUint32(cursor + 42, true),
    });
    cursor = next;
  }
  if (cursor !== bytes.length) damaged();
  return {
    has(name: string) { return entries.has(name); },
    async parse(name: string, parser: SaxesParser<{xmlns: true}>, limitMiB: number) {
      const entry = entries.get(name);
      if (!entry) throw new Error('DOCX 中缺少正文部件，请在 Word 中重新保存文档。');
      if (entry.flags & 1) throw new Error('此 Word 文档受密码保护，请另存为未加密的 .docx 后再读取。');
      if (entry.size > limitMiB * 1024 * 1024) throw new Error(`DOCX 的 ${name} 解压后超过 ${limitMiB} MiB，请拆分正文后读取。`);
      const local = viewOf(await readRange(source, entry.offset, 30, signal));
      if (local.getUint32(0, true) !== 0x04034b50 || local.getUint16(8, true) !== entry.method || (local.getUint16(6, true) & 1)) damaged();
      const data = entry.offset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
      if (data + entry.compressed > directory.offset) damaged();

      // XML is parsed incrementally; drawings, embedded objects and unrelated parts
      // are never read. A prefix may span inflate callbacks when compressed chunks split.
      parser.on('doctype', () => { throw new Error('DOCX 中的 XML 包含不支持的 DTD 声明。'); });
      parser.on('error', () => { throw new Error('DOCX 中的 XML 格式无效。'); });
      let text: TextDecoder | undefined;
      let prefix = new Uint8Array(0);
      const decoder = createZipDecoder(entry, bytes => {
        if (!text) {
          const lead = new Uint8Array(prefix.length + Math.min(bytes.length, 4 - prefix.length));
          lead.set(prefix);
          lead.set(bytes.subarray(0, lead.length - prefix.length), prefix.length);
          bytes = bytes.subarray(lead.length - prefix.length);
          prefix = lead;
          if (lead.length < 4) return;
          const word = viewOf(lead).getUint16(0);
          const encoding = word === 0xfffe || word === 0x3c00 ? 'utf-16le' : word === 0xfeff || word === 0x003c ? 'utf-16be' : 'utf-8';
          text = new TextDecoder(encoding, {fatal:true});
          parser.write(text.decode(lead, {stream:true}));
        }
        parser.write(text.decode(bytes, {stream:true}));
      });
      if (!entry.compressed) damaged();
      for (let pos = 0; pos < entry.compressed; pos += 64 * 1024) {
        const chunk = await readRange(source, data + pos, Math.min(64 * 1024, entry.compressed - pos), signal);
        decoder.push(chunk, pos + chunk.length === entry.compressed);
      }
      if (!text) damaged();
      parser.write(text.decode()).close();
    },
  };
}
