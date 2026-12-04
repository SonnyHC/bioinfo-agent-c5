import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createScriptExecutor } from '../web/src/script-execution';
import type { DesktopRunner, RunScriptRequest, ScriptEnvironment, ScriptRun } from '../web/src/script-run-types';
import runnerModule from '../desktop/runner.cjs';
import environments from '../desktop/runner-environments.cjs';

const chat = '9485bd11-9c8f-4bd1-a3d8-710ef63f1190';
const script = { name: 'analysis.py', content: 'print("run")' };

function fixture() {
  let hold = false;
  let failed = false;
  const starts: RunScriptRequest[] = [];
  const stopped: string[] = [];
  const discarded: string[] = [];
  const parts: { path: string; size: number; offset: number; bytes: Uint8Array }[] = [];
  const records = new Map<string, ScriptRun>();
  const environments: ScriptEnvironment[] = [
    { id: 'system-python', language: 'python', label: 'Python' },
    { id: 'system-r', language: 'r', label: 'R' },
    { id: 'conda-st', language: 'python', label: '分析 Python' },
  ];
  const runner: DesktopRunner = {
    async listEnvironments() { return environments; },
    async beginInputs() { return 'input-session'; },
    async appendInput(_id, _chat, part) { parts.push({ ...part, bytes: new Uint8Array(part.bytes) }); },
    async discardInputs(id) { discarded.push(id); },
    async start(request) {
      starts.push(request);
      const run: ScriptRun = { id: 'run-' + starts.length, conversationId: request.conversationId,
        scriptName: request.script.name, environmentId: request.environmentId, status: 'running',
        stdout: '', stderr: '', artifacts: [], startedAt: new Date().toISOString() };
      records.set(run.id, run);
      return { ...run };
    },
    async get(id) {
      const run = records.get(id);
      assert.ok(run, 'requested a known run');
      if (run.status === 'running' && !hold) {
        run.status = failed ? 'failed' : 'completed';
        run.exitCode = failed ? 1 : 0;
        run.stderr = failed ? 'missing dependency' : '';
        run.artifacts = failed ? [] : [{ name: 'result.png', size: 5 }];
      }
      return { ...run };
    },
    async stop(id) {
      stopped.push(id);
      const run = records.get(id)!;
      run.status = 'stopped';
      return { ...run };
    },
    async list() { return [...records.values()]; },
    async readArtifact() { return Uint8Array.from([1, 2, 3, 4, 5]); },
    async saveArtifact() { return true; },
  };
  const execute = createScriptExecutor({
    getReader: () => undefined,
    async *iterateDatasetFiles() { yield { index: 0, path: '项目/raw 原始.zip', size: 3 }; yield { index: 1, path: '项目/empty.txt', size: 0 }; },
    async *readDatasetFileChunks() { yield Uint8Array.from([80, 75]); yield Uint8Array.from([3]); },
    pollIntervalMs: 1,
    changed() {},
  });
  return { runner, execute, starts, parts, stopped, discarded, records, environments,
    hold: () => { hold = true; }, fail: () => { failed = true; } };
}

test('chooses the matching analysis environment, preserves ZIP/folder paths and waits for real completion', async () => {
  const f = fixture();
  const stages: string[] = [];
  const run = await f.execute({ runner: f.runner, conversationId: chat, script, datasetId: 'data',
    files: [script, { name: 'helper.py', content: 'value = 1' }],
    async onStarted(record) { await Promise.resolve(); stages.push('started:' + record.id); },
    async onProgress(_text, record) { if (record) { await Promise.resolve(); stages.push(record.status); } },
  });
  assert.equal(run.status, 'completed');
  assert.equal(f.starts[0].environmentId, 'conda-st');
  assert.deepEqual(f.starts[0].files, [{ name: 'helper.py', content: 'value = 1' }]);
  assert.equal(f.starts[0].inputSession, 'input-session');
  assert.deepEqual(f.parts.map(({ path, offset, size }) => [path, offset, size]), [
    ['项目/raw 原始.zip', 0, 3], ['项目/raw 原始.zip', 2, 3], ['项目/empty.txt', 0, 0],
  ]);
  assert.deepEqual(f.parts.slice(0, 2).flatMap(part => [...part.bytes]), [80, 75, 3]);
  assert.deepEqual(stages, ['started:run-1', 'running', 'completed']);
  assert.deepEqual(f.discarded, []);
  const r = await f.execute({ runner: f.runner, conversationId: chat, script: { name: 'analysis.R', content: 'print(1)' } });
  assert.equal(r.environmentId, 'system-r');
});

test('deduplicates concurrent and repeated tool calls, reruns edited scripts and supports explicit manual reruns', async () => {
  const f = fixture();
  const options = { runner: f.runner, conversationId: chat, script };
  const [a, b] = await Promise.all([f.execute(options), f.execute({ ...options })]);
  assert.equal(a.id, b.id);
  assert.equal((await f.execute(options)).id, a.id);
  assert.equal(f.starts.length, 1);
  assert.notEqual((await f.execute({ ...options, script: { ...script, content: 'print("edited")' } })).id, a.id);
  assert.notEqual((await f.execute({ ...options, force: true })).id, a.id);
  assert.equal(f.starts.length, 3);
  const other = fixture();
  await f.execute({ ...options, runner: other.runner });
  assert.equal(other.starts.length, 1);
  assert.equal(f.starts.length, 3);
});

test('failed executions return their logs to the agent and remain deduplicated until script changes', async () => {
  const f = fixture(); f.fail();
  const options = { runner: f.runner, conversationId: chat, script };
  const run = await f.execute(options);
  assert.equal(run.status, 'failed');
  assert.match(run.stderr, /missing dependency/);
  assert.equal((await f.execute(options)).id, run.id);
  assert.equal(f.starts.length, 1);
});

test('a run stopped from another control returns its real status and can subsequently run unchanged', async () => {
  const f = fixture(); f.hold();
  const options = { runner: f.runner, conversationId: chat, script };
  const stopped = await f.execute({ ...options, async onStarted(record) { await f.runner.stop(record.id); } });
  assert.equal(stopped.status, 'stopped');
  f.runner.get = async id => ({ ...f.records.get(id)!, status: 'completed' });
  const retry = await f.execute(options);
  assert.equal(retry.status, 'completed');
  assert.notEqual(retry.id, stopped.id);
  assert.equal(f.starts.length, 2);
});

test('an abort during data preparation cleans its session and never launches the script', async () => {
  const f = fixture();
  const controller = new AbortController();
  const append = f.runner.appendInput;
  f.runner.appendInput = async (...args) => { await append(...args); controller.abort(); };
  await assert.rejects(f.execute({ runner: f.runner, conversationId: chat, script, datasetId: 'data', signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.starts.length, 0);
  assert.deepEqual(f.discarded, ['input-session']);
});

test('aborting after launch stops the process before rejecting and permits a later retry', async () => {
  const f = fixture(); f.hold();
  const controller = new AbortController();
  await assert.rejects(f.execute({ runner: f.runner, conversationId: chat, script, signal: controller.signal,
    async onStarted() { controller.abort('用户停止'); },
  }), { name: 'AbortError' });
  assert.deepEqual(f.stopped, ['run-1']);
  assert.deepEqual(f.discarded, []);
  f.runner.get = async id => ({ ...f.records.get(id)!, status: 'completed' });
  const retry = await f.execute({ runner: f.runner, conversationId: chat, script });
  assert.equal(retry.status, 'completed');
  assert.equal(f.starts.length, 2);
});

test('an abort while the start IPC is pending still stops the process returned by that IPC', async () => {
  const f = fixture();
  const controller = new AbortController();
  const start = f.runner.start;
  f.runner.start = async request => { const run = await start(request); controller.abort(); return run; };
  await assert.rejects(f.execute({ runner: f.runner, conversationId: chat, script, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(f.stopped, ['run-1']);
});

test('a native cached dataset is copied without reading the raw data back through JavaScript', async () => {
  const f = fixture();
  const copied: string[] = [];
  const prepared: string[] = [];
  const execute = createScriptExecutor({
    async *iterateDatasetFiles() { yield { index: 0, path: 'PBMC/raw/data.h5', size: 40_000_000 }; },
    async *readDatasetFileChunks() { throw new Error('native data should stay in the cache'); },
    async prepareLibraryFile(_id, entry) { prepared.push(entry.path); },
    getReader: () => ({
      async copyInput(_session, _chat, _dataset, entry) { copied.push(entry.path); },
      async artifactRange() { throw new Error('no output input requested'); },
    }),
    changed() {}, pollIntervalMs: 1,
  });
  await execute({ runner: f.runner, conversationId: chat, script, datasetId: 'dataset' });
  assert.deepEqual(prepared, ['PBMC/raw/data.h5']);
  assert.deepEqual(copied, prepared);
  assert.deepEqual(f.parts, []);
});

test('chains selected earlier output files by their exact nested paths and checks the conversation', async () => {
  const f = fixture();
  const prior: ScriptRun = { id: 'earlier', conversationId: chat, scriptName: 'prepare.py', environmentId: 'system-python',
    startedAt: new Date().toISOString(), status: 'completed', stdout: '', stderr: '',
    artifacts: [{ name: 'processed/counts.csv', size: 5 }, { name: 'figure.png', size: 5 }] };
  f.records.set(prior.id, prior);
  await f.execute({ runner: f.runner, conversationId: chat, script, inputsFromRun: { runId: prior.id, names: ['processed/counts.csv'] } });
  assert.deepEqual(f.parts.map(part => part.path), ['processed/counts.csv']);
  assert.deepEqual([...f.parts[0].bytes], [1, 2, 3, 4, 5]);
  await assert.rejects(f.execute({ runner: f.runner, conversationId: 'another-chat', script, inputsFromRun: { runId: prior.id } }), /当前对话/);
  await assert.rejects(f.execute({ runner: f.runner, conversationId: chat, script, inputsFromRun: { runId: prior.id, names: ['missing'] } }), /没有找到/);
});

test('reads earlier native outputs in bounded ranges, including multi-megabyte and empty artifacts', async () => {
  const f = fixture();
  const sizes = [{ name: 'results/big.rds', size: 2 * 1048576 + 7 }, { name: 'results/empty.csv', size: 0 }];
  f.records.set('earlier', { id: 'earlier', conversationId: chat, scriptName: 'prepare.R', environmentId: 'system-r',
    startedAt: new Date().toISOString(), status: 'completed', stdout: '', stderr: '', artifacts: sizes });
  const ranges: number[][] = [];
  const execute = createScriptExecutor({ getReader: () => ({
    async copyInput() { throw new Error('dataset not selected'); },
    async artifactRange(_chat, _run, _name, start, end) { ranges.push([start, end]); return new Uint8Array(end - start).fill(7); },
  }), changed() {}, pollIntervalMs: 1 });
  await execute({ runner: f.runner, conversationId: chat, script, inputsFromRun: { runId: 'earlier' } });
  assert.deepEqual(ranges, [[0, 1048576], [1048576, 2097152], [2097152, 2097159], [0, 0]]);
  assert.equal(f.parts[3].path, 'results/empty.csv');
  assert.equal(f.parts.reduce((sum, part) => sum + part.bytes.length, 0), sizes[0].size);
});

test('rejects unavailable language environments and truncated transfers before launch', async () => {
  const f = fixture();
  await assert.rejects(f.execute({ runner: f.runner, conversationId: chat, script, environmentId: 'system-r' }), /对应的已安装环境/);
  const execute = createScriptExecutor({ getReader: () => undefined,
    async *iterateDatasetFiles() { yield { index: 0, path: 'raw.zip', size: 3 }; },
    async *readDatasetFileChunks() { yield Uint8Array.from([1]); }, changed() {},
  });
  await assert.rejects(execute({ runner: f.runner, conversationId: chat, script, datasetId: 'data' }), /读取不完整/);
  assert.equal(f.starts.length, 0);
  assert.deepEqual(f.discarded, ['input-session']);
});

const python = (await environments.discoverEnvironments()).find((environment: ScriptEnvironment) => environment.id === 'system-python');
test('the execution service stages a real dataset, runs Python and feeds its actual output into a second run', { skip: !python }, async t => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'bioinfo-script-service-')));
  const native = runnerModule.createRunner(path.join(directory, 'runs'), async () => [python]);
  const runner: DesktopRunner = { ...native, async saveArtifact() { return true; } };
  t.after(async () => { await native.close(); await rm(directory, { recursive: true, force: true }); });
  const bytes = new TextEncoder().encode('value\n3\n9\n');
  const execute = createScriptExecutor({ getReader: () => undefined,
    async *iterateDatasetFiles() { yield { index: 0, path: '实验/counts.csv', size: bytes.length }; },
    async *readDatasetFileChunks() { yield bytes; }, changed() {}, pollIntervalMs: 20,
  });
  const first = await execute({ runner, conversationId: chat, datasetId: 'original', script: { name: 'prepare.py', content: [
    'import csv, pathlib',
    'with open("实验/counts.csv", encoding="utf8") as f: total = sum(int(row["value"]) for row in csv.DictReader(f))',
    'pathlib.Path("derived").mkdir()',
    'pathlib.Path("derived/total.txt").write_text(str(total))',
  ].join('\n') } });
  assert.equal(first.status, 'completed', first.stderr);
  assert.deepEqual(first.artifacts.map(file => file.name), ['derived/total.txt']);
  const second = await execute({ runner, conversationId: chat, inputsFromRun: { runId: first.id }, script: {
    name: 'finish.py', content: 'from pathlib import Path\nn = int(Path("derived/total.txt").read_text())\nPath("final.txt").write_text(str(n * 2))',
  } });
  assert.equal(second.status, 'completed', second.stderr);
  assert.deepEqual(second.artifacts.map(file => file.name), ['final.txt']);
  assert.equal(new TextDecoder().decode(await runner.readArtifact(second.id, 'final.txt')), '24');
});
