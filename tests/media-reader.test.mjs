import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readMedia } from '../desktop/media-reader.cjs';

const pathTo = name => fileURLToPath(new URL('media-reader-fixtures/' + name, import.meta.url));
const execute = promisify(execFile);
async function indexFolder(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bib-media-index-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  return dir;
}

// Independently generated with python-pptx, then reordered through its presentation manifest.
test('PPTX follows slide order, locates a table row and extracts chart data', async () => {
  const file = pathTo('study-slides.pptx');
  assert.equal((await readMedia(file, {action:'inspect'})).totalPages, 2);
  const first = await readMedia(file, {});
  assert.match(first.text, /随访示例/);
  assert.match(first.text, /Day 1 \| Day 7/);
  assert.match(first.text, /21 \| 54/);
  assert.equal(first.nextOffset, 1);
  const second = await readMedia(file, {offset:first.nextOffset});
  assert.match(second.text, /样本\t测量值[\s\S]*蓝组\t88\.42/);
  assert.equal(second.nextOffset, null);
  assert.match((await readMedia(file, {region:'第 2 页'})).text, /蓝组\t88\.42/);
  const found = await readMedia(file, {action:'search',query:'88.42'});
  assert.match(found.location, /幻灯片 2/);
  assert.match(found.text, /蓝组\t88\.42/);
  assert.doesNotMatch(found.text, /随访示例/);
  const skipped = await readMedia(file, {action:'search',query:'88.42',limit:1});
  assert.equal(skipped.nextOffset, 1);
  assert.match(skipped.text, /未找到/);
  await assert.rejects(readMedia(file, {offset:2}), /超出/);
  await assert.rejects(readMedia(file, {action:'search',query:' '}), /要查找/);
});

test('search indexes complete pages and a fresh process can read them without launching a converter', async t => {
  const dir = await indexFolder(t);
  const source = path.join(dir, 'slides.pptx');
  await copyFile(pathTo('study-slides.pptx'), source);
  const index = path.join(dir, 'index');
  const match = await readMedia(source, {action:'search',query:'蓝组'}, undefined, index);
  assert.match(match.text, /蓝组\t88\.42/);
  const [bucket] = await readdir(index);
  assert.deepEqual((await readdir(path.join(index, bucket))).sort(), ['0.json','1.json']);
  const result = await execute(process.execPath, ['-e', `
    require('node:child_process').execFile = () => { throw Error('unexpected converter'); };
    const {readMedia} = require(process.argv[1]);
    readMedia(process.argv[2], {region:'第2页'}, undefined, process.argv[3]).then(page=>console.log(page.text));
  `, fileURLToPath(new URL('../desktop/media-reader.cjs', import.meta.url)), source, index]);
  assert.match(result.stdout, /第一组\t17\.31/);
  assert.match(result.stdout, /蓝组\t88\.42/);
});

// Runtime installs on Windows/Linux opt in once PDFium/Pillow and native Tesseract
// with an English language pack are available. macOS uses the installed frameworks.
const native = process.platform === 'darwin' || process.env.BIOINFOBUDDY_TEST_PORTABLE_MEDIA === '1';
test('reads the PDF text layer, page count and independently encoded image dimensions', {skip:!native}, async () => {
  const file = pathTo('two-pages.pdf');
  assert.equal((await readMedia(file, {action:'inspect'})).totalPages, 2);
  const first = await readMedia(file, {});
  assert.match(first.text, /文字层[\s\S]*91\.35/);
  assert.equal(first.nextOffset, 1);
  assert.deepEqual((await readMedia(pathTo('measured.png'), {action:'inspect'})).dimensions, [1000,300]);
  await assert.rejects(readMedia(file, {}, AbortSignal.abort()), {name:'AbortError'});
});

test('OCR reads the scanned PDF page and a standalone image and delivers an on-demand JPEG', {skip:!native}, async t => {
  const scan = await readMedia(pathTo('two-pages.pdf'), {offset:1});
  assert.match(scan.location, /第 2 页/);
  assert.match(scan.text, /OCR[\s\S]*B17\s+42\.75/);
  assert.equal(scan.nextOffset, null);
  const match = await readMedia(pathTo('two-pages.pdf'), {action:'search',query:'42.75'});
  assert.match(match.location, /第 2 页/);
  const file = pathTo('measured.png');
  const plain = await readMedia(file, {});
  assert.match(plain.text, /B17\s+42\.75/);
  assert.equal(plain.imageDataUrl, undefined);
  const index = await indexFolder(t);
  const visual = await readMedia(file, {includeImage:true}, undefined, index);
  assert.match(visual.text, /42\.75/);
  assert.match(visual.imageDataUrl, /^data:image\/jpeg;base64,\/9j\//);
  assert.deepEqual(visual.dimensions, [1000,300]);
  assert(Buffer.from(visual.imageDataUrl.split(',')[1], 'base64').byteLength <= 150_000);
  const [bucket] = await readdir(index);
  const indexed = await readFile(path.join(index, bucket, '0.json'), 'utf8');
  assert.match(indexed, /42\.75/);
  assert.doesNotMatch(indexed, /base64|imageDataUrl/);
});
