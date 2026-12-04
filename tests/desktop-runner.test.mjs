import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile, symlink, link, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import runnerModule from '../desktop/runner.cjs';
import environments from '../desktop/runner-environments.cjs';

const {createRunner} = runnerModule;
const available = await environments.discoverEnvironments();

async function setup(t) {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(),'BioInfoBuddy 运行测试 ')));
  const root = path.join(temp,'runs');
  const runner = createRunner(root,async () => available);
  t.after(async () => { await runner.close(); await rm(temp,{recursive:true,force:true}); });
  return {root,runner,temp};
}

async function waitFor(runner,id,predicate) {
  for (let poll = 0; poll < 300; poll++) {
    const run = await runner.get(id);
    if (predicate(run)) return run;
    await delay(40);
  }
  throw new Error('脚本未在测试时间内返回。');
}

for (const language of ['python','r']) {
  const runtime = available.find(entry => entry.id === 'system-' + language);
  test(language + ' runs a real script with original CSV data, persists logs, exports nested artifacts and scopes history', {skip: !runtime}, async t => {
    const {runner,root,temp} = await setup(t);
    const conversationId = randomUUID();
    const content = language === 'python' ? [
      'import csv, pathlib, sys', 'from helper import double',
      'rows = list(csv.DictReader(open("原始 data.csv", encoding="utf8")))',
      'total = double(sum(int(row["n"]) for row in rows))', 'print("total =", total)',
      'print("progress", file=sys.stderr)', 'pathlib.Path("结果 folder").mkdir()',
      'pathlib.Path("结果 folder/result.csv").write_text("total\\n" + str(total) + "\\n")',
    ].join('\n') : [
      'source("helper.R")', 'x <- read.csv("原始 data.csv")', 'total <- double.n(sum(x$n))',
      'cat("total =", total, "\\n")', 'message("progress")', 'dir.create("结果 folder")',
      'writeLines(c("total", as.character(total)), "结果 folder/result.csv")',
    ].join('\n');
    const helper = language === 'python' ? {name:'helper.py',content:'def double(n): return n * 2'} : {name:'helper.R',content:'double.n <- function(x) 2 * x'};
    const name = language === 'python' ? '运行 100%&.py' : '运行 100%&.R';
    const started = await runner.start({conversationId,environmentId:runtime.id,script:{name,content},files:[helper],inputs:[{name:'原始 data.csv', bytes:Buffer.from('n\n9\n12\n')}]});
    const run = await waitFor(runner,started.id,item => item.status !== 'running');
    assert.equal(run.status,'completed',run.error + '\n' + run.stderr);
    assert.equal(run.exitCode,0); assert.match(run.stdout,/total = 42/); assert.match(run.stderr,/progress/);
    assert.equal(run.scriptContent,content);
    assert.deepEqual(run.artifacts.map(file => file.name),['结果 folder/result.csv']);
    assert.deepEqual(await runner.list(randomUUID()),[]);
    const [summary] = await runner.list(conversationId);
    assert.equal(summary.id,run.id); assert.equal(summary.stdout,''); assert.equal(summary.scriptContent,undefined);
    const restarted = createRunner(root);
    assert.equal((await restarted.get(run.id)).status,'completed');
    const artifact = run.artifacts[0].name;
    assert.equal((await restarted.readArtifact(run.id,artifact)).toString().replaceAll('\r',''),'total\n42\n');
    await restarted.copyArtifact(run.id,artifact,path.join(temp,'导出.csv'));
    assert.equal((await readFile(path.join(temp,'导出.csv'),'utf8')).replaceAll('\r',''),'total\n42\n');
    await assert.rejects(restarted.readArtifact(run.id,'../script.txt'),/未找到/);
  });
}

test('rejects invalid script names and name collisions before launching', async t => {
  const {runner} = await setup(t);
  const req = {conversationId:randomUUID(),environmentId:'system-python',script:{name:'test.py',content:'print(1)'}};
  for (const name of ['../test.py','-'] ) await assert.rejects(runner.start({...req,script:{...req.script,name}}));
  await assert.rejects(runner.start({...req,inputs:[{name:'TEST.py',bytes:new Uint8Array()}]}),/文件重名/);
  await assert.rejects(runner.start({...req,environmentId:'unavailable'}),/已安装环境/);
  await assert.rejects(runner.start({...req,conversationId:'../outside'}),/对话 ID/);
  await assert.rejects(runner.get('../outside'),/运行 ID/);
});

const python = available.find(item => item.id === 'system-python');

test('streams a nested 10x dataset and a multi-megabyte raw file into a real Python run', {skip:!python}, async t => {
  const {runner,root} = await setup(t);
  const conversationId = randomUUID();
  const inputSession = await runner.beginInputs(conversationId);
  const input = (path, size, offset, bytes) => runner.appendInput(inputSession,conversationId,{path,size,offset,bytes});
  const matrix = Buffer.from('%%MatrixMarket matrix coordinate integer general\n1 1 1\n1 1 9\n');
  const names = Buffer.from('ExampleGene\n');
  await input('实验/filtered_feature_bc_matrix/matrix.mtx',matrix.length,0,matrix);
  await input('实验/filtered_feature_bc_matrix/features.tsv',names.length,0,names);
  await input('实验/empty.txt',0,0,Buffer.alloc(0));
  const block = Buffer.alloc(1024 * 1024,41);
  const size = block.length * 3;
  for (let offset = 0; offset < size; offset += block.length) await input('实验/raw.bin',size,offset,block);
  const content = [
    'from pathlib import Path', 'p = Path("实验")', 'm = p / "filtered_feature_bc_matrix"',
    'assert (m / "features.tsv").read_bytes() == b"ExampleGene\\n"',
    'assert (m / "matrix.mtx").read_text().endswith("1 1 9\\n")', 'assert (p / "empty.txt").stat().st_size == 0',
    'with (p / "raw.bin").open("rb") as f:',
    '    blocks = list(sum(block) for block in iter(lambda: f.read(1024 * 1024), b""))',
    'assert blocks == [41 * 1024 * 1024] * 3', '(m / "generated.txt").write_text("ok")',
  ].join('\n');
  const started = await runner.start({conversationId,environmentId:python.id,script:{name:'read.py',content},inputSession});
  const run = await waitFor(runner,started.id,item => item.status !== 'running');
  assert.equal(run.status,'completed',run.stderr);
  assert.deepEqual(run.artifacts.map(f => f.name),['实验/filtered_feature_bc_matrix/generated.txt']);
  assert.equal((await runner.readArtifact(run.id,run.artifacts[0].name)).toString(),'ok');
  await assert.rejects(readFile(path.join(root,run.id,'work','实验','raw.bin')),{code:'ENOENT'});
  assert.deepEqual(await readdir(root),[run.id]);
});

test('incomplete, cancelled, conflicting and out-of-order input transfers never launch a script', async t => {
  const {runner,root} = await setup(t);
  const c = randomUUID();
  const spec = {conversationId:c,environmentId:'system-python',script:{name:'work.py',content:'print(1)'}};
  const put = (s,p,size,offset,bytes) => runner.appendInput(s,c,{path:p,size,offset,bytes:Buffer.from(bytes)});
  const s1 = await runner.beginInputs(c);
  await put(s1,'raw/counts',3,0,'a');
  await assert.rejects(runner.discardInputs(s1,randomUUID()), /本对话/);
  if (python) await assert.rejects(runner.start({...spec,inputSession:s1}), /尚未写完/);
  await assert.rejects(put(s1,'raw/counts',3,2,'b'), /顺序/);
  const s2 = await runner.beginInputs(c);
  await assert.rejects(put(s2,'../outside',1,0,'a'), /路径/);
  const s3 = await runner.beginInputs(c);
  await put(s3,'folder/nested',1,0,'a');
  await assert.rejects(put(s3,'Folder/other',1,0,'a'), /重名/);
  const s4 = await runner.beginInputs(c);
  await put(s4,'raw/input',2,0,'a');
  await runner.discardInputs(s4,c);
  if (python) {
    const s5 = await runner.beginInputs(c);
    await put(s5,'WORK.py/data',1,0,'a');
    await assert.rejects(runner.start({...spec,inputSession:s5}), /重名/);
  }
  assert.deepEqual(await readdir(root),[]);
});

test('records the real nonzero exit status and stderr', {skip:!python}, async t => {
  const {runner} = await setup(t);
  const start = await runner.start({conversationId:randomUUID(),environmentId:python.id,script:{name:'bad.py',content:'raise RuntimeError("example dependency error")'}});
  const run = await waitFor(runner,start.id,item => item.status !== 'running');
  assert.equal(run.status,'failed'); assert.equal(run.exitCode,1); assert.match(run.stderr,/example dependency error/);
});

test('stopping an active process stops its descendants as well', {skip:!python}, async t => {
  const {runner,root} = await setup(t);
  const content = [
    'import subprocess,sys,time',
    'subprocess.Popen([sys.executable,"-c","import pathlib,time; time.sleep(1.25); pathlib.Path(\'late\').touch()"])',
    'print("child started",flush=True)', 'time.sleep(60)',
  ].join('\n');
  const start = await runner.start({conversationId:randomUUID(),environmentId:python.id,script:{name:'wait.py',content}});
  await waitFor(runner,start.id,item => item.stdout.includes('child started'));
  assert.equal((await runner.stop(start.id)).status,'stopped');
  await delay(1400);
  await assert.rejects(readFile(path.join(root,start.id,'work','late')),{code:'ENOENT'});
});

test('exports only regular produced files and checks the path again at read time', {skip:!python || process.platform === 'win32'}, async t => {
  const {runner,root,temp} = await setup(t);
  const outside = path.join(temp,'outside.txt');
  await writeFile(outside,'private');
  const start = await runner.start({conversationId:randomUUID(),environmentId:python.id,script:{name:'files.py',content:
    'import os, pathlib\nbase=pathlib.Path.cwd().parents[2]\nos.symlink(base/"outside.txt","linked")\nos.link(base/"outside.txt","hard")\npathlib.Path("output").mkdir()\npathlib.Path("output/result").write_text("ok")'}});
  const run = await waitFor(runner,start.id,item => item.status !== 'running');
  assert.equal(run.status,'completed',run.stderr);
  assert.deepEqual(run.artifacts.map(f => f.name),['output/result']);
  const output = path.join(root,run.id,'work','output');
  await rm(output,{recursive:true}); await symlink(temp,output); await link(outside,path.join(temp,'result'));
  await assert.rejects(runner.readArtifact(run.id,'output/result'),/普通文件/);
});

test('large console output retains a downloadable copy of the entire stream', {skip:!python}, async t => {
  const {runner} = await setup(t);
  const start = await runner.start({conversationId:randomUUID(),environmentId:python.id,script:{name:'verbose.py',content:'print("START" + ("中" * 100000) + "END")'}});
  const run = await waitFor(runner,start.id,item => item.status !== 'running');
  assert.equal(run.status,'completed'); assert.ok(run.stdout.length <= 64000); assert.match(run.stdout,/完整日志/);
  const artifact = run.artifacts.find(item => item.name.endsWith('/stdout.log'));
  const all = await runner.readArtifact(start.id,artifact.name);
  assert.equal(all.toString('utf8').trimEnd(),'START' + '中'.repeat(100000) + 'END');
});

test('managed activation uses the selected prefix and preserves the original script path', {skip:!python || process.platform === 'win32'}, async t => {
  const {temp} = await setup(t);
  const prefix = path.join(temp,'test prefix');
  const conda = path.join(temp,'conda');
  const {chmod,mkdir} = await import('node:fs/promises');
  await mkdir(prefix);
  await writeFile(conda,'#!/bin/sh\n[ "$1" = run ] && [ "$2" = --prefix ] && [ "$4" = --no-capture-output ] || exit 17\nTEST_BIO_PREFIX="$3"; export TEST_BIO_PREFIX; shift 4; exec "$@"\n');
  await chmod(conda,0o700);
  const runtime = {...python,id:'conda-fixture',conda,prefix};
  const runner = createRunner(path.join(temp,'managed'),async () => [runtime]);
  t.after(() => runner.close());
  const name = "file with $ and &.py";
  const start = await runner.start({conversationId:randomUUID(),environmentId:runtime.id,script:{name,content:'import os, pathlib\nprint(os.environ["TEST_BIO_PREFIX"])\nprint(pathlib.Path(__file__).name)'}});
  const run = await waitFor(runner,start.id,item => item.status !== 'running');
  assert.equal(run.status,'completed',run.stderr);
  assert.deepEqual(run.stdout.trimEnd().split('\n'),[prefix,name]);
});
