import assert from 'node:assert/strict';
import {test} from 'node:test';
import 'fake-indexeddb/auto';
import {importDatasets} from '../web/src/data-import';
import {executeTool} from '../web/src/agent-tools';
import {runAgent,type Message} from '../web/src/agent-loop';
import {list,read,remove,save} from '../web/src/storage';
import {readFileContent} from '../web/src/file-reading';

const signal=new AbortController().signal;
function entry(name:string,content:string){
  const f=new File([content],name);
  Object.defineProperty(f,'webkitRelativePath',{value:'资料/'+name});return f;
}
function call(name:string,args:unknown):Message{
  return {role:'assistant',content:null,tool_calls:[{id:crypto.randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]};
}
test('an agent can find file 150, read the final line and answer after six manifest pages',async()=>{
  const files=Array.from({length:149},(_,i)=>entry(i+'.txt','占位'));
  files.push(entry('目标.txt','日志开始\n标记 Sigma-916'));
  const data=await importDatasets(files);
  let lists=0;
  const messages=await runAgent({messages:[{role:'user',content:'请找到目标日志的末行'}],signal,
    changed:async()=>{},execute:(n,a)=>executeTool(n,a,signal),
    async request(messages){
      const last=messages.at(-1)!;
      if(last.role==='user')return call('bio_list_dataset_files',{datasetId:data.id,offset:0});
      const result=JSON.parse(last.content!);
      if(Array.isArray(result.files)){
        lists++;const target=result.files.find((f:{path:string})=>f.path.endsWith('/目标.txt'));
        return target?call('bio_read_file',{datasetId:data.id,path:target.path,region:'tail'}):call('bio_list_dataset_files',{datasetId:data.id,offset:result.nextOffset});
      }
      assert.match(result.text,/Sigma-916/);return {role:'assistant',content:result.text};
    }});
  assert.equal(lists,6);assert.match(messages.at(-1)!.content!,/Sigma-916/);
  const direct=await executeTool('bio_list_dataset_files',{datasetId:data.id,query:'目标'},signal) as {files:unknown[]};
  assert.equal(direct.files.length,1);
});
test('folder imports query real CSV rows despite duplicate headings, formula-like strings and the ten-row preview',async()=>{
  const lines=['样本,方向,方向',...Array.from({length:16},(_,i)=>'A'+i+',-,'+(i+20))];
  const data=await importDatasets([entry('counts.csv',lines.join('\n')),entry('说明.md','有效正文')]);
  const got=await readFileContent({datasetId:data.id,fileIndex:0},{region:'A17:C17'},signal);
  assert.match(got.text,/A15\t-\t35/);
  assert.match(got.location,/17/);
  await remove('datasets',data.id);
  await assert.rejects(readFileContent({datasetId:data.id,fileIndex:0},{region:'A17:C17'},signal));
});
test('chat navigation lists titles without loading document excerpts and preserves old messages on demand',async()=>{
  const chat={id:crypto.randomUUID(),createdAt:new Date().toISOString(),title:'验收',messages:[{role:'assistant',content:'全文'}]};
  await save('chats',chat);
  const summaries=await list<typeof chat>('chatList');
  assert.deepEqual(summaries.find(c=>c.id===chat.id),{id:chat.id,title:chat.title,createdAt:chat.createdAt});
  assert.deepEqual((await read<typeof chat>('chats',chat.id)).messages,chat.messages);
});
