import { unzipSync } from 'fflate';
import { list, read, save } from './storage';
import { importDatasets, listDatasetFiles, publicDataset, readDatasetFileChunks, type StoredDataset } from './data-import';
import type { Plan, Run } from './types';

export { importDatasets, iterateDatasetFiles, listDatasetFiles, readDatasetFileChunks } from './data-import';

type SavedRun = Omit<Run, 'artifacts'> & { files: { name: string; blob: Blob }[] };
type SavedPlan = Plan & { sourceSha256: string };
const urls = new Map<string, string>();
const types: Record<string, string> = { png: 'image/png', svg: 'image/svg+xml', pdf: 'application/pdf', zip: 'application/zip', json: 'application/json', csv: 'text/csv', py: 'text/plain', txt: 'text/plain' };

function publicRun({ files, ...run }: SavedRun): Run {
  return { ...run, artifacts: files.map(file => {
    const key = `${run.id}/${file.name}`;
    if (!urls.has(key)) urls.set(key, URL.createObjectURL(file.blob));
    return { name: file.name, url: urls.get(key)! };
  }) };
}

async function encoded(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(binary);
}

async function analysis(action: string, dataset?: {name:string;file:Blob}, config?: unknown, signal?: AbortSignal) {
  const response = await fetch('/api/analysis', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...(dataset ? { name: dataset.name, file: await encoded(dataset.file) } : {}), config }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `分析服务返回 ${response.status}，请稍后重试。`);
  }
  return response;
}

export function importDataset(file: File, signal?: AbortSignal) {
  return importDatasets([file], {signal});
}

// These legacy plot functions still accept only a small table in one request.
async function plotTable(id: string) {
  const record = await read<StoredDataset>('datasets', id);
  const dataset = publicDataset(record);
  if (dataset.kind === 'raw' || dataset.bytes > 2 * 1024 * 1024) {
    throw new Error('请选择桌面端的 R 或 Python 脚本分析这份数据。');
  }
  if ('file' in record) return {...dataset, file:record.file};
  const {files} = await listDatasetFiles(id, 0, 1);
  if (!files.length) throw new Error('本地表格缺少文件。');
  const chunks: BlobPart[] = [];
  for await (const chunk of readDatasetFileChunks(id, files[0])) chunks.push(chunk);
  return {...dataset, file:new Blob(chunks)};
}

const runLocks = new Set<string>();
async function runPlan(id: string, signal?: AbortSignal): Promise<Run> {
  if (runLocks.has(id)) throw new Error('此方案正在运行，请稍候。');
  runLocks.add(id);
  try {
    const plan = await read<SavedPlan>('plans', id);
    if (plan.status !== 'approved') throw new Error('此方案尚未确认，无法运行。');
    const dataset = await plotTable(plan.datasetId);
    const record = { id: crypto.randomUUID(), planId: id, datasetId: dataset.id, createdAt: new Date().toISOString() };
    let result: SavedRun;
    try {
      const response = await analysis('render', dataset, plan, signal);
      const zip = new Uint8Array(await response.arrayBuffer());
      const entries = unzipSync(zip);
      const summary = JSON.parse(new TextDecoder().decode(entries['summary.json']));
      const files = Object.entries(entries).map(([name, data]) => ({ name, blob: new Blob([new Uint8Array(data)], { type: types[name.split('.').pop()!] || 'application/octet-stream' }) }));
      files.push({ name: 'bundle.zip', blob: new Blob([zip], { type: 'application/zip' }) });
      result = { ...record, status: 'completed', summary, files };
    } catch (reason) {
      result = { ...record, status: 'failed', summary: { rows: 0 }, files: [], error: reason instanceof Error ? reason.message : '绘图失败。' };
      await save('runs', result);
      throw reason;
    }
    // Don't replace successful output with a failed record if persistence fails.
    await save('runs', result);
    return publicRun(result);
  } finally { runLocks.delete(id); }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  let result: unknown;
  if (path === '/status') result = await (await analysis('status')).json();
  else if (path === '/datasets' && method === 'POST') {
    const files = (init?.body as FormData).getAll('file');
    if (!files.every((file): file is File => file instanceof File)) throw new Error('请选择数据文件。');
    result = await importDatasets(files, {signal:init?.signal ?? undefined});
  } else if (path === '/datasets') result = { datasets: (await list<StoredDataset>('datasets')).map(publicDataset) };
  else if (/^\/datasets\/[^/]+$/.test(path)) result = publicDataset(await read<StoredDataset>('datasets', path.split('/')[2]));
  else if (path === '/plans' && method === 'POST') {
    const dataset = await plotTable(body.datasetId);
    const config = Object.fromEntries(['chart', 'layout', 'x', 'y', 'group', 'valueColumns', 'missing', 'title', 'xLabel', 'yLabel'].filter(key => body[key] !== undefined).map(key => [key, body[key]]));
    const preview = await (await analysis('preview', dataset, config, init?.signal ?? undefined)).json();
    result = await save('plans', { ...config, ...preview, datasetId: dataset.id, sourceSha256: dataset.sha256,
      id: crypto.randomUUID(), status: 'draft', createdAt: new Date().toISOString() });
  } else if (path === '/plans') result = { plans: await list<Plan>('plans') };
  else if (/^\/plans\/[^/]+\/approve$/.test(path) && method === 'POST') {
    const plan = await read<SavedPlan>('plans', path.split('/')[2]);
    result = await save('plans', { ...plan, status: 'approved' });
  } else if (/^\/plans\/[^/]+\/run$/.test(path) && method === 'POST') result = await runPlan(path.split('/')[2], init?.signal ?? undefined);
  else if (/^\/plans\/[^/]+$/.test(path)) result = await read<Plan>('plans', path.split('/')[2]);
  else if (path === '/runs') result = { runs: (await list<SavedRun>('runs')).map(publicRun) };
  else if (/^\/runs\/[^/]+$/.test(path)) result = publicRun(await read<SavedRun>('runs', path.split('/')[2]));
  else throw new Error('不支持此操作。');
  return result as T;
}

export const post = <T>(path: string, body?: unknown, signal?: AbortSignal) => api<T>(path, {
  method: 'POST', signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
