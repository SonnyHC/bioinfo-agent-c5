import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import 'fake-indexeddb/auto';
import { api, importDatasets, iterateDatasetFiles, listDatasetFiles, readDatasetFileChunks } from '../web/src/api.ts';
import { FILE_CHUNK_BYTES, remove, save } from '../web/src/storage.ts';
import type { Dataset, DatasetFile } from '../web/src/types.ts';

function source(path: string, content: BlobPart = '') {
  const file = new File([content], path.split('/').at(-1)!);
  if (path.includes('/')) Object.defineProperty(file, 'webkitRelativePath', {value:path});
  return file;
}

async function sha256(id: string, file: DatasetFile) {
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const chunk of readDatasetFileChunks(id, file)) {
    assert(chunk.byteLength <= FILE_CHUNK_BYTES);
    bytes += chunk.byteLength;
    digest.update(chunk);
  }
  assert.equal(bytes, file.size);
  return digest.digest('hex');
}

test('large and unknown data preserve the original bytes without a network request or whole-file read', async () => {
  const payload = Buffer.alloc(9 * 1024 * 1024 + 17, 5);
  payload[2 * FILE_CHUNK_BYTES] = 119;
  const file = source('sample.unknown', payload);
  const expected = createHash('sha256').update(payload).digest('hex');
  file.arrayBuffer = async () => { throw new Error('whole-file read'); };
  const oldFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('unexpected upload'); };
  try {
    const dataset = await importDatasets([file]);
    assert.equal(dataset.bytes, file.size);
    assert.equal(dataset.kind, 'raw');
    assert(!('rows' in dataset));
    const {files} = await listDatasetFiles(dataset.id);
    assert.deepEqual(files, [{index:0, path:'sample.unknown', size:payload.length}]);
    assert.equal(await sha256(dataset.id, files[0]), expected);
    const viaApi = await api<Dataset>('/datasets/' + dataset.id);
    assert.deepEqual(viaApi, dataset);
    await assert.rejects(api('/plans', {method:'POST', body:JSON.stringify({datasetId:dataset.id})}), /桌面端/);
  } finally { globalThis.fetch = oldFetch; }
});

test('folder imports preserve nested paths, empty files and identify 10x matrices and Visium spatial files', async () => {
  const mex = ['matrix.mtx.gz','features.tsv.gz','barcodes.tsv.gz'].map(name => source('sample/filtered_feature_bc_matrix/' + name));
  const spatial = source('sample/spatial/tissue_positions.csv', 'barcode,in_tissue');
  assert.match((await importDatasets(mex)).format, /10x.*MEX/);
  const dataset = await importDatasets([...mex, spatial]);
  assert.equal(dataset.name, 'sample');
  assert.match(dataset.format, /Visium/);
  const page = await listDatasetFiles(dataset.id, 1, 2);
  assert.equal(page.total, 4);
  assert.deepEqual(page.files.map(file => file.path), mex.slice(1).map(file => file.webkitRelativePath));
  const full = [];
  for await (const file of iterateDatasetFiles(dataset.id)) full.push(file.path);
  assert.deepEqual(full, [...mex, spatial].map(file => file.webkitRelativePath));
  assert.equal((await listDatasetFiles(dataset.id, 42)).files.length, 0);
  const h5 = source('sample/filtered_feature_bc_matrix.h5', 'h5');
  assert.match((await importDatasets([h5, spatial])).format, /Visium/);
  assert.doesNotMatch((await importDatasets([source('other/filtered_feature_bc_matrix.h5'), spatial])).format, /Visium/);
  assert.match((await importDatasets([source('example.h5ad')])).format, /AnnData/);
  assert.match((await importDatasets([source('a_1.fastq.gz'), source('a_2.fq.gz')])).format, /FASTQ/);
  await assert.rejects(importDatasets([source('bad/../matrix.mtx')]), /路径无效/);
  await assert.rejects(importDatasets([h5,h5]), /重复路径/);
});

test('a cancelled chunk write rolls back binary and manifest records; a new import succeeds', async () => {
  async function counts() {
    const db = await new Promise<IDBDatabase>((resolve,reject) => {
      const handle = indexedDB.open('bioinfobuddy-browser-v1');
      handle.onsuccess = () => resolve(handle.result);
      handle.onerror = () => reject(handle.error);
    });
    try {
      return await Promise.all(['datasets', 'datasetChunks', 'datasetFiles'].map(store => new Promise<number>((resolve,reject) => {
        const request = db.transaction(store).objectStore(store).count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      })));
    } finally { db.close(); }
  }
  const before = await counts();
  const file = source('cancel.test', Buffer.alloc(FILE_CHUNK_BYTES * 3));
  const controller = new AbortController();
  await assert.rejects(importDatasets([file], {signal:controller.signal, onProgress(progress) {
    if (progress.loadedBytes >= FILE_CHUNK_BYTES) controller.abort();
  }}), {name:'AbortError'});
  assert.deepEqual(await counts(), before);
  const retried = await importDatasets([file]);
  assert.deepEqual(await counts(), [before[0]+1,before[1]+3,before[2]+1]);
  await remove('datasets', retried.id);
  assert.deepEqual(await counts(), before);
});

test('structured tables and old saved datasets expose the same file stream; unparseable tables still import', async () => {
  const file = source('table.csv','group,value\nA,4\n');
  const expected = createHash('sha256').update('group,value\nA,4\n').digest('hex');
  const dataset = await importDatasets([file]);
  assert(dataset.kind === 'table');
  assert.equal(dataset.sha256, expected);
  assert.equal(dataset.rows, 1);
  const legacy = {id:'legacy-csv', name:'old.csv', file:new Blob([file]),createdAt:'2026-01-01', rows:1, columns:[], preview:[],warnings:[],sha256:expected};
  await save('datasets',legacy);
  for (const id of [dataset.id, legacy.id]) {
    const {files,total} = await listDatasetFiles(id);
    assert.equal(total, 1);
    assert.equal(await sha256(id, files[0]), expected);
  }
  const listResult = await api<{datasets:Dataset[]}>('/datasets');
  assert.equal(listResult.datasets.find(row => row.id === legacy.id)?.bytes, file.size);
  const malformed = await importDatasets([source('broken.xlsx', 'not a workbook')]);
  assert.equal(malformed.kind, 'raw');
  assert.equal(malformed.warnings.length, 1);
});

test('tables above the old 2 MiB limit can be inspected locally without submitting to the legacy plotting API', async () => {
  const file = source('large.csv', 'name,value\n' + ('a'.repeat(200) + ',42\n').repeat(11000));
  assert(file.size > 2 * 1024 * 1024);
  const dataset = await importDatasets([file]);
  assert(dataset.kind === 'table');
  assert.equal(dataset.rows, 11000);
  await assert.rejects(api('/plans', {method:'POST',body:JSON.stringify({datasetId:dataset.id})}), /桌面端/);
});
