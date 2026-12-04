'use strict';

const fs = require('node:fs/promises');
const { constants, createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { spawn, execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { discoverEnvironments, interpreterEnvironment } = require('./runner-environments.cjs');

const { validId, validName, nameKey, createInputSessions, releaseCopies } = require('./run-inputs.cjs');
const logLimit = 64000;
const earlierLog = '〔此处显示近期输出，完整日志可在输出文件中保存〕\n';

function validateStart(request) {
  if (!request || !validId(request.conversationId)) throw new Error('对话 ID 无效。');
  const {script, files = [], inputs = []} = request;
  if (!script || !validName(script.name) || !/\.(r|py)$/i.test(script.name)) throw new Error('请选择 R 或 Python 脚本。');
  if (!Array.isArray(files) || !Array.isArray(inputs)) throw new Error('输入文件列表无效。');
  const entries = new Map();
  function add(name, data) {
    if (!validName(name)) throw new Error('文件名无效。');
    if (entries.has(nameKey(name))) throw new Error('工作目录内文件重名：' + name);
    entries.set(nameKey(name), {name, data});
  }
  for (const file of [script, ...files]) {
    if (!file || typeof file.content !== 'string' || file.content.includes('\0')) throw new Error('脚本内容无效。');
    add(file.name, file.content);
  }
  for (const input of inputs) {
    if (!(input?.bytes instanceof Uint8Array)) throw new Error('输入文件内容无效。');
    add(input.name, input.bytes);
  }
  return entries;
}

async function fileIdentity(work, relative) {
  if (typeof relative !== 'string' || !relative.split('/').every(validName)) throw new Error('输出文件名无效。');
  const expected = path.join(work, ...relative.split('/'));
  const actual = await fs.realpath(expected);
  if (expected !== actual) throw new Error('请选择工作目录中的普通文件。');
  const info = await fs.lstat(expected);
  if (!info.isFile() || info.nlink !== 1) throw new Error('请选择工作目录中的普通文件。');
  return {expected, info};
}

async function outputs(work, staged) {
  const results = [];
  async function visit(prefix) {
    const directory = prefix ? path.join(work, prefix) : work;
    if (await fs.realpath(directory) !== directory) return;
    for (const entry of await fs.readdir(directory, {withFileTypes:true})) {
      if (!validName(entry.name)) continue;
      const relative = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) await visit(relative);
      if (!entry.isFile() || staged.has(nameKey(relative))) continue;
      try {
        const {info} = await fileIdentity(work, relative);
        results.push({name:relative, size:info.size});
      } catch { /* Ignore replaced files and links. */ }
    }
  }
  await visit('');
  return results.sort((a,b) => a.name.localeCompare(b.name));
}

function appendLog(record, stream, message) {
  const text = record[stream] + message;
  record[stream] = text.length <= logLimit ? text : earlierLog + text.slice(-(logLimit - earlierLog.length));
}

async function terminateTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows','System32','taskkill.exe');
    await new Promise((resolve,reject) => {
      execFile(taskkill, ['/PID',String(child.pid),'/T','/F'], { windowsHide:true }, error => {
        if (error && child.exitCode === null && child.signalCode === null) reject(new Error('停止脚本失败：' + error.message));
        else resolve();
      });
    });
  } else {
    try { process.kill(-child.pid,'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

function createRunner(directory, discover = discoverEnvironments) {
  const active = new Map();
  let shuttingDown = false;
  const initialization = (async () => {
    await fs.mkdir(directory, {recursive:true,mode:0o700});
    const root = await fs.realpath(directory);
    // A crash may leave a persisted in-progress marker from the previous instance.
    for (const item of await fs.readdir(root, {withFileTypes:true})) {
      if (item.isDirectory() && item.name.startsWith('.inputs-') && validId(item.name.slice(8))) {
        await fs.rm(path.join(root,item.name), {recursive:true,force:true});
        continue;
      }
      if (!item.isDirectory() || !validId(item.name)) continue;
      try {
        await releaseCopies(path.join(root,item.name));
      } catch { /* Retry cleanup when the next instance starts. */ }
      try {
        const record = await readRecord(root,item.name);
        if (record.status === 'running') {
          record.status = 'failed'; record.exitCode = null; record.finishedAt = new Date().toISOString();
          record.error = '应用上次异常退出，未能记录脚本的最终结果。';
          await writeRecord(root,record);
        }
      } catch { /* Other run records remain available if one was not fully written. */ }
    }
    return root;
  })();

  const inputSessions = createInputSessions(initialization);

  function runDir(root,id) {
    if (!validId(id)) throw new Error('运行 ID 无效。');
    return path.join(root,id);
  }
  async function writeRecord(root,record) {
    const dir = runDir(root,record.id);
    const temp = path.join(dir,'run-' + randomUUID() + '.tmp');
    await fs.writeFile(temp,JSON.stringify(record),{flag:'wx',mode:0o600});
    await fs.rename(temp,path.join(dir,'run.json'));
  }
  async function readRecord(root,id) {
    const dir = runDir(root,id);
    if (await fs.realpath(dir) !== dir) throw new Error('运行记录无效。');
    return JSON.parse(await fs.readFile(path.join(dir,'run.json'),'utf8'));
  }
  function small(record) {
    return {...record,stdout:'',stderr:''};
  }
  async function listEnvironments() {
    return (await discover()).map(({id,label,language}) => ({id,label,language}));
  }
  async function start(request) {
    if (shuttingDown) throw new Error('应用正在关闭。');
    const entries = validateStart(request);
    const runtime = (await discover()).find(item => item.id === request.environmentId);
    const language = /\.r$/i.test(request.script.name) ? 'r' : 'python';
    if (!runtime || runtime.language !== language) throw new Error('请选择与脚本对应的已安装环境。');
    const env = await interpreterEnvironment(runtime);
    const root = await initialization;
    const record = {id:randomUUID(),conversationId:request.conversationId,scriptName:request.script.name,environmentId:runtime.id,
      status:'running',startedAt:new Date().toISOString(),stdout:'',stderr:'',artifacts:[]};
    const base = runDir(root,record.id);
    const work = path.join(base,'work');
    await fs.mkdir(base,{mode:0o700});
    try {
      if (request.inputSession !== undefined) {
        const session = inputSessions.takeInputs(request.inputSession,request.conversationId);
        try {
          for (const key of entries.keys()) {
            if (session.paths.has(key)) throw new Error('工作目录内文件重名：' + session.paths.get(key));
          }
          const names = [...session.files].map(key => session.paths.get(key));
          await fs.writeFile(path.join(base,'input-files.json'),JSON.stringify(names),{flag:'wx',mode:0o600});
          await fs.rename(session.work,work);
          for (const key of session.files) entries.set(key, null);
        } catch (error) {
          await fs.rm(session.work,{recursive:true,force:true});
          throw error;
        }
      } else await fs.mkdir(work,{mode:0o700});
      await fs.writeFile(path.join(base,'script.txt'),request.script.content,{flag:'wx',mode:0o600});
      for (const entry of entries.values()) {
        if (entry) await fs.writeFile(path.join(work,entry.name),entry.data,{flag:'wx',mode:0o600});
      }
      await writeRecord(root,record);
      if (shuttingDown) throw new Error('应用正在关闭。');
    } catch (error) {
      await fs.rm(base,{recursive:true,force:true});
      throw error;
    }
    const state = {record,child:null,stopping:false,done:null};
    active.set(record.id,state);
    const args = [language === 'r' ? '--vanilla' : '-u', path.join(work,request.script.name)];
    const child = spawn(runtime.executable,args,{cwd:work,env,shell:false,windowsHide:true,detached:process.platform !== 'win32',stdio:['ignore','pipe','pipe']});
    state.child = child;
    const logFiles = [];
    for (const stream of ['stdout','stderr']) {
      child[stream].setEncoding('utf8');
      child[stream].on('data',chunk => appendLog(record,stream,chunk));
      const file = path.join(base,stream + '.log');
      const writer = createWriteStream(file,{flags:'wx',mode:0o600});
      const saved = new Promise(resolve => {
        writer.once('finish',() => resolve(true));
        writer.once('error',error => {
          appendLog(record,'stderr','\n保存运行日志失败：' + error.message);
          resolve(false);
        });
      });
      child[stream].pipe(writer);
      logFiles.push({file,stream,saved});
    }
    child.once('error',error => { record.error = error.message; });
    state.done = new Promise(resolve => {
      child.once('close',async (code,signal) => {
        record.exitCode = code;
        record.finishedAt = new Date().toISOString();
        const status = state.stopping ? 'stopped' : !record.error && code === 0 ? 'completed' : 'failed';
        if (status === 'failed' && !record.error) record.error = code === null ? '脚本被信号终止：' + signal : '脚本退出码 ' + code;
        try {
          let logDir;
          for (const log of logFiles) {
            if (!await log.saved) continue;
            if (record[log.stream].startsWith(earlierLog)) {
              logDir ??= await fs.mkdtemp(path.join(work,'运行日志-'));
              await fs.rename(log.file,path.join(logDir,log.stream + '.log'));
            } else await fs.unlink(log.file);
          }
          record.artifacts = await outputs(work,entries);
        }
        catch (error) { appendLog(record,'stderr','\n读取输出目录失败：' + error.message); }
        try { await releaseCopies(base); }
        catch (error) { appendLog(record,'stderr','\n清理运行输入失败：' + error.message); }
        record.status = status;
        try { await writeRecord(root,record); active.delete(record.id); }
        catch (error) { appendLog(record,'stderr','\n运行记录保存失败：' + error.message); }
        resolve();
      });
    });
    return small(record);
  }
  async function get(id) {
    const root = await initialization;
    const record = active.get(id)?.record || await readRecord(root,id);
    return {...record,scriptContent:await fs.readFile(path.join(runDir(root,id),'script.txt'),'utf8')};
  }
  async function stop(id) {
    await initialization;
    const state = active.get(id);
    if (!state) return small(await readRecord(await initialization,id));
    if (state.record.status === 'running' && !state.stopping) {
      state.stopping = true;
      try { await terminateTree(state.child); }
      catch (error) { state.stopping = false; throw error; }
    }
    await state.done;
    return small(state.record);
  }
  async function list(conversationId) {
    if (!validId(conversationId)) throw new Error('对话 ID 无效。');
    const root = await initialization;
    const runs = [];
    for (const item of await fs.readdir(root,{withFileTypes:true})) {
      if (!item.isDirectory() || !validId(item.name)) continue;
      try {
        const record = active.get(item.name)?.record || await readRecord(root,item.name);
        if (record.conversationId === conversationId) runs.push(small(record));
      } catch { /* Skip incomplete records. */ }
    }
    return runs.sort((a,b) => b.startedAt.localeCompare(a.startedAt));
  }
  async function openArtifact(id,name) {
    const root = await initialization;
    const record = active.get(id)?.record || await readRecord(root,id);
    if (!record.artifacts.some(file => file.name === name)) throw new Error('未找到此输出文件。');
    const {expected,info} = await fileIdentity(path.join(runDir(root,id),'work'),name);
    const handle = await fs.open(expected, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino) throw new Error('输出文件已变化，请重新运行。');
      return handle;
    } catch (error) { await handle.close(); throw error; }
  }
  async function readArtifact(id,name) {
    const handle = await openArtifact(id,name);
    try {
      if ((await handle.stat()).size > 64 * 1024 * 1024) throw new Error('该文件较大，请使用保存文件。');
      return await handle.readFile();
    } finally { await handle.close(); }
  }
  async function copyArtifact(id,name,destination) {
    const handle = await openArtifact(id,name);
    // Stream via a neighboring temporary file so a failed export never truncates the user's file.
    const temp = path.join(path.dirname(destination),'.bioinfobuddy-' + randomUUID() + '.tmp');
    try {
      await pipeline(handle.createReadStream({autoClose:false}),createWriteStream(temp,{flags:'wx',mode:0o600}));
      await fs.rename(temp,destination);
    } finally {
      await handle.close();
      await fs.rm(temp,{force:true});
    }
  }
  async function close() {
    shuttingDown = true;
    await initialization;
    await Promise.allSettled([inputSessions.discardAll(), ...[...active.keys()].map(stop)]);
  }
  async function beginInputs(conversationId) {
    if (shuttingDown) throw new Error('应用正在关闭。');
    return inputSessions.beginInputs(conversationId);
  }
  return {listEnvironments,start,get,stop,list,readArtifact,copyArtifact,close,
    async openChatArtifact(chat,id,name) {
      if (!validId(chat) || (await readRecord(await initialization,id)).conversationId !== chat) throw Error('请从生成文件的对话读取结果。');
      return openArtifact(id,name);
    },
    copyCachedInput:inputSessions.copyCachedInput,
    beginInputs,appendInput:inputSessions.appendInput,discardInputs:inputSessions.discardInputs,discardPending:inputSessions.discardAll};
}

module.exports = {createRunner};
