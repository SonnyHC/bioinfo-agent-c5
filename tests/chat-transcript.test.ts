import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message, ToolEvent } from '../web/src/agent-loop';
import { makeFileEdit, writeChatFileTool } from '../web/src/chat-files';
import { chatTranscript, recoverToolCalls } from '../web/src/chat-transcript';

const call = (id: string) => ({ id, type: 'function' as const, function: { name: writeChatFileTool, arguments: '{}' } });

test('a turn reports net changes from the previous saved script and retains older versions', () => {
  const messages: Message[] = [
    { role: 'user', content: '写一个脚本' },
    { role: 'assistant', content: '```r\na <- 1\nb <- 2\n```' },
    { role: 'user', content: '改一下' },
    { role: 'assistant', content: null, tool_calls: [call('first'), call('last')] },
    { role: 'assistant', content: '已更新。\n\n```r\na <- 1\nb <- 3\n```' },
  ];
  const events: ToolEvent[] = [
    { id: 'first', name: writeChatFileTool, state: 'done', file: makeFileEdit('analysis.R', 'a <- 1\nc <- 5\nb <- 3\n') },
    { id: 'last', name: writeChatFileTool, state: 'done', file: makeFileEdit('analysis.R', 'a <- 1\nb <- 3\n') },
  ];
  const view = chatTranscript(messages, events);
  assert.equal(view.archived.get(1)?.[0].content, 'a <- 1\nb <- 2\n');
  assert.deepEqual(view.latest.map(({ name, added, removed }) => ({ name, added, removed })), [{ name: 'analysis.R', added: 1, removed: 1 }]);
  assert.deepEqual(view.prose.get(4), [{ text: '已更新。' }]);
  const next = chatTranscript([...messages, { role: 'user', content: '谢谢' }], events);
  assert.deepEqual(next.latest, []);
  assert.deepEqual(next.archived.get(4), view.latest);
});

test('a reload keeps completed files and closes interrupted calls in the original order', () => {
  const partial: Message[] = [
    { role: 'user', content: '写两个文件' },
    { role: 'assistant', content: null, tool_calls: [call('a'), call('b')] },
    { role: 'tool', tool_call_id: 'a', content: '{"name":"first.R"}' },
  ];
  const recovered = recoverToolCalls(partial);
  assert.deepEqual(recovered.slice(0, 3), partial);
  assert.equal(recovered[3].tool_call_id, 'b');
  assert.match(recovered[3].content!, /已中断/);
  assert.deepEqual(recoverToolCalls(recovered), recovered);
  const view = chatTranscript(recovered, [
    { id: 'a', name: writeChatFileTool, state: 'done', file: makeFileEdit('first.R', 'x <- 1') },
    { id: 'b', name: writeChatFileTool, state: 'error', file: makeFileEdit('second.R', 'y <- 2') },
  ]);
  assert.deepEqual(view.fileContents, { 'first.R': 'x <- 1' });
});

test('output spans many requests and survives a reload as one complete answer', async () => {
  const {runAgent} = await import('../web/src/agent-loop');
  const {modelRequestBody} = await import('../web/src/model-api');
  const controller = new AbortController();
  const segments = Array.from({length:15}, (_,i)=>`第${i+1}段。\n`+'说明文字。'.repeat(3000)+`第${i+1}段结尾。\n`);
  let persisted: Message[] = [{role:'user',content:'写长文'}];
  let i=0;
  const request = async (messages: Message[], hint?: string): Promise<Message> => {
    if (i) assert.match(hint!, /续写/);
    const body = modelRequestBody({provider:'deepseek',key:'local-test-only',model:'demo',workspace:'',remember:false},messages,[],hint);
    assert(Buffer.byteLength(JSON.stringify(body)) < 512000);
    return {role:'assistant',content:segments[i++],finishReason:i===segments.length?'stop':'length'};
  };
  const execute = async () => assert.fail('no tool requested');
  await assert.rejects(runAgent({messages:persisted,signal:controller.signal,request,execute,
    changed:async (messages, _event, awaiting) => {
      persisted = structuredClone(messages);
      assert.equal(awaiting,true);
      if (i===4) controller.abort();
    },
  }));
  assert.equal(persisted.at(-1)?.pending,'text');
  assert.equal(persisted.at(-1)?.content,segments.slice(0,4).join(''));
  const result=await runAgent({messages:recoverToolCalls(persisted),request,execute,signal:new AbortController().signal,changed:async()=>{}});
  assert.equal(result.length,2);
  assert.equal(result[1].pending,undefined);
  assert.equal(result[1].content,segments.join(''));
  assert.equal(i,15);
});

test('truncated tool arguments and code fences never publish partial files; staged chunks resume in order', async () => {
  const {runAgent} = await import('../web/src/agent-loop');
  const file='example.R', original='old\n';
  const controller=new AbortController();
  const events=new Map<string,ToolEvent>();
  let persisted: Message[] = [{role:'user',content:'写一个长脚本'}];
  let round=0;
  const content=Array.from({length:9},(_,i)=>`print(${i+1})\n`);
  const request=async (_messages: Message[],hint?: string): Promise<Message>=>{
    round++;
    const chunk = (args: string) => [{id:'repeat',type:'function' as const,function:{name:writeChatFileTool,arguments:args}}];
    if (round===1) return {role:'assistant',content:'准备脚本。',finishReason:'length',tool_calls:chunk('{"name":"example.R","content":')};
    if (round===2) assert.match(hint!, /未执行/);
    if (round===11) return {role:'assistant',content:'脚本完成。',finishReason:'stop'};
    if (round>2) assert.match(hint!,new RegExp('等待第 '+(round-1)+' 段'));
    const part=round-1;
    return {role:'assistant',content:null,finishReason:'tool_calls',tool_calls:chunk(JSON.stringify({name:file,content:content[part-1],part,final:part===9}))};
  };
  const changed=async (messages:Message[],event?:ToolEvent)=>{
    persisted=structuredClone(messages);
    if (event) events.set(event.id,structuredClone(event));
    if (event?.detail?.includes('第 4 段') && event.state==='done') controller.abort();
  };
  const options = {request,changed,execute:async()=>assert.fail('file writes are internal'),fileContents:{[file]:original}};
  await assert.rejects(runAgent({...options,messages:persisted,signal:controller.signal}));
  assert.equal([...events.values()].filter(e=>e.file).length,0);
  await runAgent({...options,messages:recoverToolCalls(persisted),signal:new AbortController().signal});
  assert.deepEqual([...events.values()].filter(e=>e.file).map(e=>e.file?.content),[content.join('')]);
  assert.equal(chatTranscript(persisted,[...events.values()]).latest[0].content,content.join(''));
  assert.equal(chatTranscript([{role:'assistant',content:'```r\nprint(',pending:'text'}],[]).latest.length,0);
});

test('a provider repeating a truncated segment exits with the checkpoint preserved',async()=>{
  const {runAgent} = await import('../web/src/agent-loop');
  let attempts=0, checkpoint:Message[]=[];
  await assert.rejects(runAgent({messages:[{role:'user',content:'test'}],signal:new AbortController().signal,
    request:async()=>{ attempts++; return {role:'assistant',content:'重复。',finishReason:'length'}; },
    execute:async()=>{},changed:async messages=>{checkpoint=messages;},
  }),/没有新增/);
  assert.equal(attempts,3);
  assert.equal(checkpoint.at(-1)?.content,'重复。');
});

test('historical scripts use the helper version from their own turn', () => {
  const turns: Message[] = [
    { role:'user', content:'write a module' },
    { role:'assistant', content:'```python filename="helper.py"\nvalue = 1\n```' },
    { role:'user', content:'create an entry point' },
    { role:'assistant', content:'```python filename="main.py"\nfrom helper import value\nprint(value)\n```' },
    { role:'user', content:'update the module' },
    { role:'assistant', content:'```python filename="helper.py"\nvalue = 2\n```' },
  ];
  const view = chatTranscript(turns, []);
  assert.deepEqual(view.filesAtTurn(3).map(f => f.name), ['helper.py','main.py']);
  assert.equal(view.filesAtTurn(3)[0].content.trim(), 'value = 1');
  assert.equal(view.filesAtTurn()[0].content.trim(), 'value = 2');
});
