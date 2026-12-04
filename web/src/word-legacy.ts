import { CompoundFile, hasOleMagic } from '@mdgate/containers';
import { doc } from '@mdgate/doc';
import { Lexer, type MarkedToken, type Token } from 'marked';
import type { WordBlock, WordContent, WordSource } from './word-content';

const formatMessage = '请选择 Word 97–2003 的 .doc 文件，或在 Word 中另存为 .docx。';
const encryptedMessage = '此 Word 文档已加密，请在 Word 中打开并另存为未加密副本。';
const damagedMessage = '旧版 Word 文件结构无效，请在 Word 中打开并重新保存。';
class LegacyWordError extends Error {}

// The legacy decoder materializes the OLE file and four arrays indexed by Word
// character position. Bound its working set separately from file import/storage.
const maxFileBytes = 64 * 1024 * 1024;
const maxStoryCharacters = 4_000_000;

function checkWordHeader(bytes: Uint8Array) {
  const storage = CompoundFile.open(bytes);
  if (storage.exists('EncryptedPackage') || storage.exists('EncryptionInfo')) throw new LegacyWordError(encryptedMessage);
  if (!storage.exists('WordDocument')) throw new LegacyWordError(formatMessage);
  const word = storage.readStream('WordDocument');
  const header = new DataView(word.buffer, word.byteOffset, word.byteLength);
  if (word.length < 12 || header.getUint16(0, true) !== 0xa5ec || header.getUint16(2, true) < 0xc1) {
    throw new LegacyWordError(formatMessage);
  }
  const flags = header.getUint16(10, true);
  if (flags & 0x8100) throw new LegacyWordError(encryptedMessage);
  // FibRgLw97 follows the fixed FibBase and FibRgW97. Count all stories that
  // the decoder indexes, including headers, annotations and text boxes.
  if (word.length < 108 || header.getUint16(32, true) !== 14 || header.getUint16(62, true) < 22) {
    throw new LegacyWordError(damagedMessage);
  }
  let characters = 0;
  for (const offset of [76, 80, 84, 92, 96, 100, 104]) characters += header.getUint32(offset, true);
  if (characters > maxStoryCharacters) throw new LegacyWordError('旧版 Word 正文过长，请另存为 .docx 后读取。');
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };

function inlineText(tokens: Token[]): string {
  // No Markdown extensions are installed on this standalone lexer.
  return (tokens as MarkedToken[]).map(token => {
    switch (token.type) {
      case 'br': return '\n';
      case 'html': return /^<br\s*\/?>$/i.test(token.raw) ? '\n' : '';
      case 'escape': return token.text;
      case 'text':
        if (token.tokens) return inlineText(token.tokens);
        return token.text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => entities[name]);
      case 'codespan': return token.text;
      case 'strong': case 'em': case 'del': case 'link': return inlineText(token.tokens);
      default: return '';
    }
  }).join('');
}

function collectBlocks(tokens: Token[], blocks: WordBlock[]) {
  for (const token of tokens as MarkedToken[]) {
    switch (token.type) {
      case 'table': {
        const rows = [token.header, ...token.rows].map(row => row.map(cell => inlineText(cell.tokens)));
        blocks.push({ kind: 'table', rows });
        break;
      }
      case 'blockquote': case 'list_item': collectBlocks(token.tokens, blocks); break;
      case 'list': collectBlocks(token.items, blocks); break;
      case 'heading': case 'paragraph': case 'text': case 'code': {
        const text = token.type !== 'code' && token.tokens ? inlineText(token.tokens) : token.text;
        if (text.trim()) blocks.push({ kind: 'paragraph', text });
        break;
      }
    }
  }
}

export async function readLegacyWord(source: WordSource, signal?: AbortSignal): Promise<WordContent> {
  signal?.throwIfAborted();
  if (source.size < 8) throw new Error(formatMessage);
  const signature = await source.read(0, 8);
  signal?.throwIfAborted();
  if (!hasOleMagic(signature)) throw new Error(formatMessage);
  if (source.size > maxFileBytes) throw new Error('旧版 Word 文件超过 64 MiB，请在 Word 中另存为 .docx 后读取。');
  const bytes = await source.read(0, source.size);
  signal?.throwIfAborted();
  if (bytes.length !== source.size) throw new Error(damagedMessage);
  let markdown: string;
  try {
    checkWordHeader(bytes);
    ({ markdown } = await doc().convert(bytes));
  } catch (error) {
    if (error instanceof LegacyWordError) throw error;
    throw new Error(damagedMessage, { cause: error });
  }
  signal?.throwIfAborted();
  const blocks: WordBlock[] = [];
  collectBlocks(Lexer.lex(markdown, { gfm: true }), blocks);
  return { blocks };
}
