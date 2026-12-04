import test from 'node:test';
import assert from 'node:assert/strict';
import { chatRequest } from '../serverless/chat-handler.mjs';
import { modelRequestBody, requestModel } from '../web/src/model-api.ts';
import type { Message } from '../web/src/agent-loop.ts';
import { providers, savedSettings, storeSettings } from '../web/src/model-settings.ts';
const base = {apiKey:'test-key-only',messages:[{role:'user',content:'hello'}]};
const answer = () => new Response(JSON.stringify({choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}]}));

test('all seven domestic presets send official destinations and model-specific parameters', async () => {
  assert.deepEqual(Object.keys(providers),['deepseek','qwen','glm','kimi','doubao','minimax','baidu']);
  for (const [provider,config] of Object.entries(providers)) {
    for (const model of config.models) {
      const result = await chatRequest({...base,provider,model},async (url:string,init:RequestInit)=>{
        assert.equal(url,config.endpoint);assert.equal(init.redirect,'error');
        assert.equal((init.headers as Record<string,string>).Authorization,'Bearer test-key-only');
        const sent = JSON.parse(String(init.body));
        assert.equal(sent.stream,false);assert.equal(sent.model,model);
        assert.equal(sent.tools,undefined);
        if (provider==='minimax') {assert.equal(sent.reasoning_split,true);assert.equal(sent.max_completion_tokens,16384);assert.equal(sent.max_tokens,undefined);}
        if (provider==='glm'&&model==='glm-5.3') assert.equal(sent.thinking,undefined,'GLM-5.3 cannot disable thinking');
        if (provider==='qwen') assert.equal(sent.enable_thinking,false);
        if (provider==='deepseek'||provider==='doubao') assert.deepEqual(sent.thinking,{type:'disabled'});
        return answer();
      });
      assert.equal(result.status,200);
    }
  }
  for (const provider of ['openai','__proto__','http://127.0.0.1']) assert.equal((await chatRequest({...base,provider,model:'x'},()=>{throw Error('must not call');})).status,400);
});

test('Qwen workspace is restricted to an official DNS label, never an arbitrary URL',async()=>{
  const config = {...base,provider:'qwen',model:'qwen-plus'};
  assert.equal((await chatRequest({...config,workspace:'llm-test'},async(url:string)=>{assert.equal(url,'https://llm-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions');return answer();})).status,200);
  for(const workspace of ['https://evil.invalid','x@evil.invalid','../secret','x.y','-x',{}]) assert.equal((await chatRequest({...config,workspace},()=>{throw Error('must not call');})).status,400);
});

test('reasoning survives same-model tool rounds and is stripped for a different model/provider',async()=>{
  for(const provider of ['deepseek','kimi','glm','minimax'] as const) {
    const model=providers[provider].model;
    for(const same of [true,false]) {
      await chatRequest({...base,provider,model,messages:[{role:'assistant',content:null,reasoning_content:'reasoning-test',provider:same?provider:'other',model,tool_calls:[{id:'c1',type:'function',function:{name:'inspect',arguments:'{}'}}]},{role:'tool',content:'{}',tool_call_id:'c1'}]},async(_url:string,init:RequestInit)=>{
        const sent=JSON.parse(String(init.body));assert.equal(sent.messages[0].reasoning_content,same?'reasoning-test':undefined);
        assert.equal(sent.messages[0].provider,undefined);assert.equal(sent.messages[1].tool_call_id,'c1');return answer();
      });
    }
  }
});

test('website model request works without a paired service and does not expose credentials in results',async()=>{
  const originalFetch=globalThis.fetch;
  try {
    globalThis.fetch=async(url,init)=>{assert.equal(url,'/api/chat');assert.equal(JSON.parse(String(init?.body)).provider,'kimi');return new Response(JSON.stringify({message:{role:'assistant',content:'ok'}}));};
    const result=await requestModel({provider:'kimi',key:'test-key-only',model:'kimi-k3.1-pro',workspace:'',remember:false},[{role:'user',content:'hi'}],[],new AbortController().signal);
    assert.equal(result.content,'ok');assert.equal(result.provider,'kimi');assert(!JSON.stringify(result).includes('test-key-only'));
  } finally {globalThis.fetch=originalFetch;}
});

test('provider settings isolate credentials, migrate old DeepSeek names and respect session-only storage',()=>{
  const descriptors=['localStorage','sessionStorage'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)] as const);
  const local=new Map<string,string>(),session=new Map<string,string>();
  for(const [key,map] of [['localStorage',local],['sessionStorage',session]] as const) Object.defineProperty(globalThis,key,{configurable:true,value:{getItem:(key:string)=>map.get(key)||null,setItem:(key:string,value:string)=>map.set(key,value),removeItem:(key:string)=>map.delete(key)}});
  try {
    local.set('bioinfobuddy-model','deepseek-chat');assert.equal(savedSettings('deepseek').model,'deepseek-flash');
    storeSettings({provider:'deepseek',key:'key-one-test',model:'deepseek-flash',workspace:'',remember:true});
    storeSettings({provider:'kimi',key:'key-two-test',model:'kimi-k3.1-pro',workspace:'',remember:false});
    assert.equal(savedSettings('deepseek').key,'key-one-test');assert.equal(savedSettings('kimi').key,'key-two-test');
    assert.equal(local.has('bioinfobuddy-api-key:kimi'),false);
    storeSettings({...savedSettings('deepseek'),remember:false});assert.equal(local.has('bioinfobuddy-api-key:deepseek'),false);
    assert.throws(()=>storeSettings({...savedSettings('kimi'),key:'bad\nkey-value'}));
  } finally {for(const [key,descriptor] of descriptors) if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
});

test('upstream errors stay redacted and the agent receives a truncated answer and stop reason',async()=>{
  for(const status of [400,401,403,404,429,500]) {
    const result=await chatRequest({...base,model:'deepseek-flash'},async()=>new Response('test-key-only echoed',{status}));
    assert(result.status>=400);assert(!JSON.stringify(result.data).includes('test-key-only'));
  }
  const partial = await chatRequest({...base,model:'deepseek-flash'},async()=>Response.json({choices:[{message:{role:'assistant',content:'已经写到这里'},finish_reason:'length'}]}));
  assert.equal(partial.status,200);
  assert.equal(partial.data.message.content,'已经写到这里');
  assert.equal(partial.data.finishReason,'length');
});

test('the request budget counts UTF-8 bytes and retains the question and tool/result pairs',()=>{
  const records: Message[] = [{role:'system',content:'系统'}];
  for (let i=0; i<80; i++) records.push({role:'user',content:`旧问题 ${i}`},{role:'assistant',content:'旧内容'.repeat(2000)});
  records.push({role:'user',content:'最新问题'});
  for (let i=0; i<120; i++) {
    records.push({role:'assistant',content:null,tool_calls:[{id:String(i),type:'function',function:{name:'tool',arguments:'{}'}}]},
      {role:'tool',tool_call_id:String(i),content:'字'.repeat(8000)});
  }
  records.push({role:'assistant',content:'首'.repeat(200_000)+'续写锚点',pending:'text'});
  const settings = {provider:'deepseek' as const,model:'demo',workspace:'',key:'local-test-only',remember:false};
  const body = modelRequestBody(settings, records, [], '接着写');
  assert(Buffer.byteLength(JSON.stringify(body)) <= 512_000);
  assert(body.messages.length <= 100);
  assert.equal(body.messages[0].content,'系统');
  assert(body.messages.some(m=>m.content==='最新问题'));
  assert(body.messages.at(-2)?.content?.endsWith('续写锚点'));
  assert.equal(body.messages.at(-1)?.content,'接着写');
  for (const [i, message] of body.messages.entries()) if (message.role==='tool') {
    assert.equal(body.messages[i-1].tool_calls?.[0].id,message.tool_call_id);
  }
  assert.equal(records.at(-1)?.content?.length,200004);
  assert.equal(records.length,403);
});

test('a smaller provider window retries with less history and retains the active answer tail',async()=>{
  const messages:Message[]=[{role:'system',content:'系统'}];
  for (let i=0;i<50;i++) messages.push({role:'user',content:`问题${i}`},{role:'assistant',content:'旧答案。'.repeat(700)});
  messages.push({role:'user',content:'现在的问题'},{role:'assistant',content:'长文。'.repeat(10_000)+'当前位置',pending:'text'});
  const sizes:number[]=[];
  const originalFetch=globalThis.fetch;
  try {
    globalThis.fetch=async (_url,init)=>{
      const raw=String(init?.body);
      sizes.push(Buffer.byteLength(raw));
      const sent=JSON.parse(raw);
      assert(sent.messages.some((message:Message)=>message.content==='现在的问题'));
      assert(sent.messages.at(-2).content.endsWith('当前位置'));
      return sizes.length<3 ? Response.json({code:'context_length'},{status:400})
        : Response.json({message:{role:'assistant',content:'余下部分。'},finishReason:'stop'});
    };
    const received=await requestModel({provider:'qwen',key:'local-only-key',model:'demo',workspace:'',remember:false},messages,[],new AbortController().signal,'续写');
    assert.equal(received.content,'余下部分。');
    assert.equal(sizes.length,3);
    assert(sizes[0]>sizes[1] && sizes[1]>sizes[2]);
  } finally {globalThis.fetch=originalFetch;}

  const upstream=await chatRequest({...base,model:'demo'},async()=>Response.json({error:{code:'context_length_exceeded',message:'includes test-key-only'}},{status:400}));
  assert.equal(upstream.data.code,'context_length');
  assert(!JSON.stringify(upstream.data).includes('test-key-only'));
});

test('the web gateway decodes UTF-8 only after joining request chunks',async()=>{
  const {default:handler}=await import('../serverless/chat-handler.mjs');
  const originalFetch=globalThis.fetch;
  let status=0, response='';
  try {
    const bytes=Buffer.from(JSON.stringify({...base,model:'demo',messages:[{role:'user',content:'续写中文。'}]}));
    const split=bytes.indexOf(Buffer.from('续')) + 1;
    globalThis.fetch=async (_url,init)=>{
      assert.equal(JSON.parse(String(init?.body)).messages[0].content,'续写中文。');
      return answer();
    };
    await handler({method:'POST',headers:{'content-type':'application/json'},async *[Symbol.asyncIterator](){yield bytes.subarray(0,split);yield bytes.subarray(split);}},
      {setHeader(){},set statusCode(value:number){status=value;},end(value:string){response=value;}});
    assert.equal(status,200); assert.equal(JSON.parse(response).message.content,'ok');
  } finally {globalThis.fetch=originalFetch;}
});

test('the proxy accepts the complete tool list including local Word reading', async () => {
  const {toolDefinitions} = await import('../web/src/agent-tools.ts');
  const result = await chatRequest({...base, provider:'deepseek', model:'deepseek-chat', tools:toolDefinitions}, async (_url:string, init:RequestInit) => {
    const {tools} = JSON.parse(String(init.body));
    assert.deepEqual(tools, toolDefinitions);
    assert(tools.some((tool:{function:{name:string}}) => tool.function.name === 'bio_read_word_document'));
    return answer();
  });
  assert.equal(result.status, 200);
});

test('a visual file result reaches the provider after all tool replies and stays out of later questions', async () => {
  const imageDataUrl='data:image/png;base64,aGVsbG8=';
  const calls=['f1','f2'].map(id=>({id,type:'function' as const,function:{name:'bio_read_file',arguments:'{}'}}));
  const msgs:Message[]=[{role:'user',content:'看图'},{role:'assistant',content:null,tool_calls:calls},
    {role:'tool',tool_call_id:'f1',content:'图像来源',imageDataUrl},{role:'tool',tool_call_id:'f2',content:'第二份结果'}];
  const settings={key:'test-key-only',provider:'qwen' as const,model:'demo',workspace:'',remember:false,vision:true};
  const body=modelRequestBody(settings,msgs,[]);
  const result=await chatRequest(body,async (_url:string,init:RequestInit)=>{
    const {messages}=JSON.parse(String(init.body));assert.deepEqual(messages.map((m:{role:string})=>m.role),['user','assistant','tool','tool','user']);
    assert.equal(messages.at(-1).content[1].image_url.url,imageDataUrl);return answer();
  });
  assert.equal(result.status,200);
  assert(!JSON.stringify(modelRequestBody({...settings,vision:false},msgs,[])).includes('image/png'));
  assert(!JSON.stringify(modelRequestBody(settings,[...msgs,{role:'user',content:'新问题'}],[])).includes('image/png'));
});
