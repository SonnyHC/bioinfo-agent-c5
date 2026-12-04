import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import runnerModule from '../desktop/runner.cjs';
import environments from '../desktop/runner-environments.cjs';
import {runAgent, type Message, type ToolEvent} from '../web/src/agent-loop';
import {writeChatFileTool} from '../web/src/chat-files';

const available = await environments.discoverEnvironments();
const browser = Object.assign(new EventTarget(), {bioInfoBuddyDesktop: {runner:undefined as unknown,platform:'macos'}});
Object.defineProperty(globalThis, 'window', {value:browser,configurable:true});
const {executeTool, toolDefinitions, systemPrompt} = await import('../web/src/agent-tools');
const call = (name:string,args:Record<string,unknown>):Message => ({role:'assistant',content:null,
  tool_calls:[{id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]});

test('desktop analysis exposes execution tools and uses complete saved files', async () => {
  assert(toolDefinitions.some(tool => tool.function.name === 'bio_run_script'));
  assert(toolDefinitions.some(tool => tool.function.name === 'bio_list_environments'));
  assert.match(systemPrompt,/随后调用 bio_run_script/);
  browser.bioInfoBuddyDesktop.runner = {listEnvironments:async()=>[]};
  const context = {files:{},progress:async()=>{}};
  await assert.rejects(executeTool('bio_run_script',{name:'missing.py'},new AbortController().signal,randomUUID(),false,context),/完整保存/);
});

for (const language of ['python','r']) {
  const runtime = available.find((item:{id:string}) => item.id === 'system-' + language);
  test(`${language}: agent writes, runs, repairs a real failure and returns an actual PNG without a Run click`, {skip:!runtime}, async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(),'bib-agent-auto-')));
    const runner = runnerModule.createRunner(path.join(root,'runs'),async()=>[runtime]);
    browser.bioInfoBuddyDesktop.runner = runner;
    t.after(async()=>{await runner.close();await rm(root,{recursive:true,force:true});});
    const filename = language === 'python' ? 'analysis.py' : 'analysis.R';
    const fail = language === 'python' ? 'raise RuntimeError("REPAIR_ME")\n' : 'stop("REPAIR_ME")\n';
    // These use standard-library/base-R graphics so the contract can be tested
    // on a clean machine without installing a plotting package.
    const fixed = language === 'python' ? [
      'import csv, struct, zlib',
      'rows = list(csv.DictReader(open("measurements.csv", encoding="utf8")))',
      'values = [int(row["value"]) for row in rows]',
      'def chunk(kind, data):',
      '    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)',
      'width, height = 80, 80',
      'pixels = b"".join(b"\\0" + b"".join(bytes((30, 80, 160)) if x < values[y // 20] * 5 else bytes((255,255,255)) for x in range(width)) for y in range(height))',
      'open("plot.png", "wb").write(b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB",width,height,8,2,0,0,0)) + chunk(b"IDAT",zlib.compress(pixels)) + chunk(b"IEND",b""))',
      'print("SUM", sum(values))',
    ].join('\n') : [
      'x <- read.csv("measurements.csv")',
      'png("plot.png", width=400, height=400)',
      'barplot(x$value, names.arg=x$sample, col="steelblue")',
      'dev.off()',
      'cat("SUM", sum(x$value), "\\n")',
    ].join('\n');
    const events = new Map<string,ToolEvent>();
    const conversationId = randomUUID();
    const signal = new AbortController().signal;
    let round = 0;
    let observedRun = '';
    const messages = await runAgent({messages:[{role:'user',content:'根据表格自动出图'}],signal,
      fileContents:{'measurements.csv':'sample,value\nA,4\nB,6\nC,9\nD,3\n'},
      request:async transcript=>{
        round++;
        if (round === 1) return call(writeChatFileTool,{name:filename,content:fail});
        if (round === 2) return call('bio_run_script',{name:filename});
        if (round === 3) {
          const failed = JSON.parse(transcript.at(-1)!.content!);
          assert.equal(failed.status,'failed');
          assert.match(failed.stderr,/REPAIR_ME/);
          return call(writeChatFileTool,{name:filename,content:fixed,part:1,final:false});
        }
        if (round === 4) return call(writeChatFileTool,{name:filename,content:'\n',part:2,final:true});
        if (round === 5) return call('bio_run_script',{name:filename});
        const result = JSON.parse(transcript.at(-1)!.content!);
        assert.equal(result.status,'completed',result.stderr);
        assert.match(result.stdout,/SUM 22/);
        assert.deepEqual(result.outputFiles,['plot.png']);
        observedRun = result.id;
        return {role:'assistant',content:'已完成，图片已保存为 plot.png。'};
      },
      execute:(name,args,context)=>executeTool(name,args,signal,conversationId,false,context),
      changed:async(_messages,event)=>{if(event)events.set(event.id,structuredClone(event));},
    });
    assert.equal(messages.at(-1)?.content,'已完成，图片已保存为 plot.png。');
    assert.equal((await runner.list(conversationId)).length,2);
    assert([...events.values()].filter(event=>event.runId).every(event=>event.state==='done'));
    assert.equal([...events.values()].filter(event=>event.runId).length,2);
    const bytes = await runner.readArtifact(observedRun,'plot.png');
    assert.deepEqual([...bytes.slice(0,8)],[137,80,78,71,13,10,26,10]);
    assert(bytes.length > 100);
    const context = {files:{[filename]:fixed+'\n','measurements.csv':'sample,value\nA,4\nB,6\nC,9\nD,3\n'},progress:async()=>{}};
    const replay = await executeTool('bio_run_script',{name:filename},signal,conversationId,false,context) as {id:string};
    assert.equal(replay.id,observedRun);
    const rerun = await executeTool('bio_run_script',{name:filename,rerun:true},signal,conversationId,false,context) as {id:string;status:string};
    assert.notEqual(rerun.id,observedRun);
    assert.equal(rerun.status,'completed');
  });
}

test('a partial entry script is never passed to the desktop runner', async()=>{
  let executions = 0;
  let round = 0;
  const result = await runAgent({messages:[{role:'user',content:'分段写一个脚本'}],signal:new AbortController().signal,
    request:async transcript=>{
      round++;
      if(round===1)return call(writeChatFileTool,{name:'pending.py',content:'print(',part:1,final:false});
      if(round===2)return call('bio_run_script',{name:'pending.py'});
      if(round===3){assert.match(transcript.at(-1)!.content!,/final=true/);return call(writeChatFileTool,{name:'pending.py',content:'42)',part:2,final:true});}
      return {role:'assistant',content:'脚本已完整保存。'};
    },execute:async()=>{executions++;},changed:async()=>{},
  });
  assert.equal(executions,0);
  assert.equal(result.at(-1)?.content,'脚本已完整保存。');
});

test('an incomplete auxiliary file blocks the entry point until the new helper version is complete', async()=>{
  let executions = 0;
  let round = 0;
  await runAgent({messages:[{role:'user',content:'更新辅助模块并运行'}],signal:new AbortController().signal,
    fileContents:{'main.py':'from helper import value\nprint(value)','helper.py':'value = 1\n'},
    request:async transcript=>{
      round++;
      if(round===1)return call(writeChatFileTool,{name:'helper.py',content:'value = ',part:1,final:false});
      if(round===2)return call('bio_run_script',{name:'main.py'});
      if(round===3){assert.match(transcript.at(-1)!.content!,/helper.py/);return call(writeChatFileTool,{name:'helper.py',content:'2\n',part:2,final:true});}
      if(round===4)return call('bio_run_script',{name:'main.py'});
      return {role:'assistant',content:'已运行新版模块。'};
    },execute:async(_name,_args,context)=>{executions++;assert.equal(context.files['helper.py'],'value = 2\n');return{status:'completed'};},changed:async()=>{},
  });
  assert.equal(executions,1);
});
