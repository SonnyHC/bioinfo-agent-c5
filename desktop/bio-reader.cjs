'use strict';
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { access } = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { discoverEnvironments, interpreterEnvironment } = require('./runner-environments.cjs');
const run = promisify(execFile);
const selected = new Map();

async function runtimes() {
  const candidates = [];
  for (const filename of [
    process.env.BIOINFO_READER_PYTHON,
    path.join(__dirname, '..', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
  ]) {
    if (!filename || !path.isAbsolute(filename)) continue;
    try { await access(filename); candidates.push({id:filename, language:'python', executable:filename}); } catch { /* optional interpreter */ }
  }
  candidates.push(...(await discoverEnvironments()).filter(env => env.language === 'python'));
  return candidates.filter((item,index) => candidates.findIndex(other => other.executable === item.executable) === index);
}

async function readBio(filename, query = {}, signal) {
  signal?.throwIfAborted();
  const key = path.basename(filename).toLowerCase().replace(/\.(bgzf?|gz)$/,'').split('.').pop();
  const candidates = selected.has(key) ? [selected.get(key)] : await runtimes();
  const attempted = new Set();
  let missing;
  for (let i = 0; i < candidates.length; i++) {
    const runtime = candidates[i];
    if (attempted.has(runtime.executable)) continue;
    attempted.add(runtime.executable);
    const env = await interpreterEnvironment(runtime);
    let result;
    try {
      const args = ['-IB', path.join(__dirname,'bio-reader.py'), filename, JSON.stringify(query)];
      const { stdout } = await run(runtime.executable, args, { cwd:os.tmpdir(), env, signal, windowsHide:true, maxBuffer:4*1024*1024, encoding:'utf8' });
      result = JSON.parse(stdout);
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code !== 'ENOENT') throw new Error('本机生信读取进程未完成：' + (error.stderr || error.message).trim().slice(-600));
      missing = 'Python';
    }
    if (result?.error && !result.dependency) throw new Error(result.error);
    if (result && !result.error) { selected.set(key, runtime); return result; }
    missing = result?.dependency || missing;
    if (selected.has(key)) { selected.delete(key); candidates.push(...await runtimes()); }
  }
  throw new Error('读取这种生信数据需要本机 Python' + (missing && missing !== 'Python' ? ' 及 ' + missing + ' 包' : '') + '。可在 Python 环境中安装所需库，或设置 BIOINFO_READER_PYTHON 指向该环境的解释器。');
}
module.exports = {readBio};
