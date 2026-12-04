import { iterateDatasetFiles, readDatasetFileChunks } from './data-import';
import { prepareLibraryFile } from './file-reading';
import type { DesktopReader } from './file-reading-types';
import type { DesktopRunner, ScriptRun } from './script-run-types';
import type { DatasetFile } from './types';

export const SCRIPT_RUNS_CHANGED = 'bioinfobuddy-script-runs-changed';

export interface ExecuteScriptOptions {
  runner: DesktopRunner;
  conversationId: string;
  script: { name: string; content: string };
  files?: { name: string; content: string }[];
  datasetId?: string;
  environmentId?: string;
  inputsFromRun?: { runId: string; names?: string[] };
  force?: boolean;
  signal?: AbortSignal;
  onStarted?: (run: ScriptRun) => void | Promise<void>;
  onProgress?: (text: string, run?: ScriptRun) => void | Promise<void>;
}

export interface ScriptExecutionDependencies {
  iterateDatasetFiles: (id: string) => AsyncIterable<DatasetFile>;
  readDatasetFileChunks: (id: string, entry: DatasetFile) => AsyncIterable<Uint8Array>;
  prepareLibraryFile: (id: string, entry: DatasetFile, signal: AbortSignal) => Promise<void>;
  getReader: () => Pick<DesktopReader, 'copyInput' | 'artifactRange'> | undefined;
  pollIntervalMs: number;
  changed: () => void;
}

interface Job {
  controller: AbortController;
  promise: Promise<ScriptRun>;
  subscribers: Set<ExecuteScriptOptions>;
  run?: ScriptRun;
  progress?: string;
  settled: boolean;
}

function aborted(signal: AbortSignal) {
  if (!signal.aborted) return;
  throw new DOMException(typeof signal.reason === 'string' ? signal.reason : '运行已停止。', 'AbortError');
}

function pause(milliseconds: number, signal: AbortSignal) {
  aborted(signal);
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(new DOMException('运行已停止。', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', abort, { once: true });
  });
}

// Observers update the UI; a render callback must not interrupt the calculation.
async function observe(callback: (() => void | Promise<void>) | undefined) {
  try { await callback?.(); } catch { /* The run and its record stay available. */ }
}

export function createScriptExecutor(overrides: Partial<ScriptExecutionDependencies> = {}) {
  const dependencies: ScriptExecutionDependencies = {
    iterateDatasetFiles, readDatasetFileChunks, prepareLibraryFile,
    getReader: () => typeof window === 'undefined' ? undefined : window.bioInfoBuddyDesktop?.reader,
    pollIntervalMs: 500,
    changed: () => {
      if (typeof window !== 'undefined') window.dispatchEvent(new Event(SCRIPT_RUNS_CHANGED));
    },
    ...overrides,
  };
  const instances = new WeakMap<DesktopRunner, Map<string, Job>>();

  async function progress(job: Job, text: string, run?: ScriptRun) {
    job.progress = text;
    if (run) job.run = run;
    for (const subscriber of job.subscribers) await observe(() => subscriber.onProgress?.(text, run));
  }

  async function run(options: ExecuteScriptOptions, job: Job, environmentId: string): Promise<ScriptRun> {
    const { runner, conversationId } = options;
    const signal = job.controller.signal;
    let inputSession: string | undefined;
    let started: ScriptRun | undefined;
    try {
      aborted(signal);
      const prior = options.inputsFromRun ? await runner.get(options.inputsFromRun.runId) : undefined;
      aborted(signal);
      if (prior && prior.conversationId !== conversationId) throw new Error('请选择当前对话中的运行产物。');
      const selectedNames = options.inputsFromRun?.names;
      if (selectedNames?.some(name => !prior?.artifacts.some(file => file.name === name))) {
        throw new Error('所选运行记录中没有找到该输出文件。');
      }
      const artifacts = prior?.artifacts.filter(file => !selectedNames || selectedNames.includes(file.name)) ?? [];
      if (options.datasetId || artifacts.length) {
        await progress(job, '正在准备运行数据…');
        inputSession = await runner.beginInputs(conversationId);
        aborted(signal);
        const reader = dependencies.getReader();
        if (options.datasetId) {
          for await (const data of dependencies.iterateDatasetFiles(options.datasetId)) {
            aborted(signal);
            await progress(job, '正在准备 ' + data.path);
            if (reader) {
              await dependencies.prepareLibraryFile(options.datasetId, data, signal);
              aborted(signal);
              await reader.copyInput(inputSession, conversationId, options.datasetId, data);
            } else {
              let offset = 0;
              if (!data.size) {
                await runner.appendInput(inputSession, conversationId, { path: data.path, size: 0, offset: 0, bytes: new Uint8Array() });
              } else {
                for await (const bytes of dependencies.readDatasetFileChunks(options.datasetId, data)) {
                  aborted(signal);
                  await runner.appendInput(inputSession, conversationId, { path: data.path, size: data.size, offset, bytes });
                  offset += bytes.length;
                }
                if (offset !== data.size) throw new Error('输入文件读取不完整：' + data.path);
              }
            }
            aborted(signal);
          }
        }
        for (const artifact of artifacts) {
          aborted(signal);
          await progress(job, '正在准备上次输出 ' + artifact.name);
          // Native range reads also support outputs larger than readArtifact's limit.
          const all = !reader ? new Uint8Array(await runner.readArtifact(prior!.id, artifact.name)) : undefined;
          if (all && all.length !== artifact.size) throw new Error('运行产物已变化：' + artifact.name);
          for (let offset = 0; offset < artifact.size || (offset === 0 && !artifact.size); offset += 1048576) {
            aborted(signal);
            const end = Math.min(artifact.size, offset + 1048576);
            const bytes = all ? all.subarray(offset, end) : new Uint8Array(await reader!.artifactRange(conversationId, prior!.id, artifact.name, offset, end));
            if (bytes.length !== end - offset) throw new Error('运行产物读取不完整：' + artifact.name);
            await runner.appendInput(inputSession, conversationId, { path: artifact.name, size: artifact.size, offset, bytes });
          }
        }
      }
      aborted(signal);
      started = await runner.start({
        conversationId, environmentId, script: options.script,
        files: options.files?.filter(file => file.name !== options.script.name), inputSession,
      });
      inputSession = undefined;
      for (const subscriber of job.subscribers) await observe(() => subscriber.onStarted?.(started!));
      await observe(dependencies.changed);
      await progress(job, '脚本运行中…', started);
      aborted(signal);
      let detail = started;
      while (detail.status === 'running') {
        detail = await runner.get(started.id);
        aborted(signal);
        await progress(job, detail.status === 'running' ? '脚本运行中…' : '脚本运行已结束。', detail);
        if (detail.status === 'running') await pause(dependencies.pollIntervalMs, signal);
      }
      await observe(dependencies.changed);
      return detail;
    } catch (error) {
      if (signal.aborted) {
        if (started) {
          const stopped = await runner.stop(started.id);
          await progress(job, '脚本已停止。', stopped);
          await observe(dependencies.changed);
        }
        aborted(signal);
      }
      throw error;
    } finally {
      if (inputSession) await runner.discardInputs(inputSession, conversationId);
    }
  }

  return async function execute(options: ExecuteScriptOptions): Promise<ScriptRun> {
    if (options.signal?.aborted) aborted(options.signal);
    const language = /\.r$/i.test(options.script.name) ? 'r' : /\.py$/i.test(options.script.name) ? 'python' : undefined;
    if (!language) throw new Error('请选择 .R 或 .py 脚本。');
    const environments = (await options.runner.listEnvironments()).filter(environment => environment.language === language);
    if (options.signal?.aborted) aborted(options.signal);
    const environment = options.environmentId ? environments.find(item => item.id === options.environmentId)
      : environments.find(item => item.id.startsWith('conda-')) ?? environments[0];
    if (!environment) throw new Error('请先在“环境配置”安装' + (language === 'r' ? ' R' : ' Python') + ' 环境，或选择对应的已安装环境。');
    let jobs = instances.get(options.runner);
    if (!jobs) { jobs = new Map(); instances.set(options.runner, jobs); }
    const key = JSON.stringify([options.conversationId, environment.id, [options.script.name, options.script.content],
      [...(options.files ?? [])].filter(file => file.name !== options.script.name).sort((a, b) => a.name.localeCompare(b.name)).map(file => [file.name, file.content]),
      options.datasetId ?? '', options.inputsFromRun ? [options.inputsFromRun.runId, options.inputsFromRun.names ? [...options.inputsFromRun.names].sort() : null] : null]);
    let job = options.force ? undefined : jobs.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, promise: undefined!, subscribers: new Set(), settled: false };
      const current = job;
      job.promise = Promise.resolve().then(() => run(options, current, environment.id));
      jobs.set(key, job);
      job.promise.then(result => {
        current.settled = true;
        if (result.status === 'stopped' && jobs!.get(key) === current) jobs!.delete(key);
      }, () => {
        current.settled = true;
        if (jobs!.get(key) === current) jobs!.delete(key);
      });
      // Retain recent results for repeated tool calls without growing for the full session.
      for (const [oldKey, oldJob] of jobs) {
        if (jobs.size <= 64) break;
        if (oldJob.settled) jobs.delete(oldKey);
      }
    }
    const current = job;
    current.subscribers.add(options);
    const abort = () => current.controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted && !current.settled) abort();
    try {
      if (current.run) await observe(() => options.onStarted?.(current.run!));
      if (current.progress) await observe(() => options.onProgress?.(current.progress!, current.run));
      return await current.promise;
    }
    finally {
      current.subscribers.delete(options);
      options.signal?.removeEventListener('abort', abort);
    }
  };
}

export const executeScript = createScriptExecutor();
