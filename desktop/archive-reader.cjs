'use strict';
const {execFile} = require('node:child_process');
const path = require('node:path');
const {promisify} = require('node:util');
const {discoverEnvironments,interpreterEnvironment} = require('./runner-environments.cjs');
const exec = promisify(execFile);
async function archive(file, query, signal, dest) {
  const runtime=(await discoverEnvironments()).find(r=>r.language==='python');
  if(!runtime) throw Error('读取压缩包需要本机 Python 3。');
  try {
    const {stdout}=await exec(runtime.executable,['-I',path.join(__dirname,'archive-reader.py'),file,JSON.stringify(query),dest || ''],{
      env:await interpreterEnvironment(runtime), signal, windowsHide:true,maxBuffer:4*1024*1024});
    const result=JSON.parse(stdout);
    if(result.error)throw Error(result.error);
    return result;
  } catch(e) { if(signal?.aborted)throw signal.reason; throw e; }
}
module.exports={archive};
