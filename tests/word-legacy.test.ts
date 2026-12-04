import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { wordSourceFromBlob } from '../web/src/word-content';
import { readLegacyWord } from '../web/src/word-legacy';

// A synthetic document written by python-docx and independently saved as
// Word 97–2003 by macOS textutil. No Office installation is used by these tests.
const fixture = new URL('./fixtures/word-legacy.doc', import.meta.url);
const source = (bytes: Uint8Array) => wordSourceFromBlob(new Blob([Uint8Array.from(bytes)]));

test('reads real Chinese DOC text and two tables offline, keeping empty and multiline cells', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network request'); });
  const { blocks } = await readLegacyWord(source(await readFile(fixture)));
  assert.deepEqual(blocks, [
    { kind: 'paragraph', text: '## 旧版研究记录 | 这是正文' },
    { kind: 'table', rows: [
      ['样本', '分组', '备注'],
      ['DOC-042', '对照组', '甲 | 乙'],
      ['DOC-108', '', '第一段\n第二段'],
    ] },
    { kind: 'paragraph', text: '两张表之间 &amp; <文字> **原样**' },
    { kind: 'table', rows: [['指标', '数值'], ['细胞数', '731']] },
    { kind: 'paragraph', text: '旧版记录结束。' },
  ]);
  assert.equal(fetch.mock.callCount(), 0);
});

test('recognizes an encrypted WordDocument header', async () => {
  const bytes = await readFile(fixture);
  const fib = bytes.indexOf(Buffer.from([0xec, 0xa5, 0xc1, 0x00]));
  assert.notEqual(fib, -1);
  bytes.writeUInt16LE(bytes.readUInt16LE(fib + 10) | 0x0100, fib + 10);
  await assert.rejects(readLegacyWord(source(bytes)), /已加密/);
});

test('reports a renamed file, truncated compound file and cancellation', async () => {
  const bytes = await readFile(fixture);
  await assert.rejects(readLegacyWord(source(new TextEncoder().encode('hello.doc'))), /97–2003/);
  await assert.rejects(readLegacyWord(source(bytes.subarray(0, 64))), /文件结构无效/);
  await assert.rejects(readLegacyWord(source(bytes), AbortSignal.abort()), { name: 'AbortError' });
});

test('checks large binary DOC files before loading their body', async () => {
  const magic = (await readFile(fixture)).subarray(0, 8);
  await assert.rejects(readLegacyWord({
    size: 100 * 1024 * 1024,
    async read(start, end) {
      assert.deepEqual([start, end], [0, 8]);
      return Uint8Array.from(magic);
    },
  }), /64 MiB/);
});
