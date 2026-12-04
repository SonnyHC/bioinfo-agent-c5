import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import { strToU8, zipSync } from 'fflate';
import { runAgent, type Message } from '../web/src/agent-loop';
import { executeTool, systemPrompt, toolDefinitions } from '../web/src/agent-tools';
import { importDatasets } from '../web/src/data-import';
import { modelRequestBody } from '../web/src/model-api';
import { save } from '../web/src/storage';
import type { WordPage } from '../web/src/word-document';

const wordTool = 'bio_read_word_document';
const signal = new AbortController().signal;
function docx(name: string, body: string) {
  const paragraph = (text: string) => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>';
  const row = (cells: string[]) => '<w:tr>' + cells.map(cell => '<w:tc>' + paragraph(cell) + '</w:tc>').join('') + '</w:tr>';
  const contents = paragraph(body) + '<w:tbl>' + row(['批次', '样本数']) + row(['蓝组', '19']) + '</w:tbl>';
  const zip = zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + contents + '</w:body></w:document>'),
  });
  return new File([zip], name);
}

function toolCall(name: string, args: Record<string, unknown>): Message {
  return { role:'assistant', content:null, tool_calls:[{id:crypto.randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}] };
}

test('an agent can answer from the body and table of a previously imported Word file on demand', async () => {
  assert(toolDefinitions.some(tool => tool.function.name === wordTool));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => assert.fail('import, document inspection, and reading must stay local');
  try {
    const dataset = await importDatasets([docx('旧导入.docx', '观察点是青石路。')]);
    await save('datasets', { ...dataset, format:'原始文件' });
    const datasetId = dataset.id;
    const registered = await executeTool('bio_list_datasets', {}, signal);
    const inspected = await executeTool('bio_inspect_dataset', {datasetId}, signal) as {fileIndex:number; path:string; note:string};
    assert.equal(inspected.fileIndex, 0);
    assert.equal(inspected.path, '旧导入.docx');
    assert.match(inspected.note, /bio_read_word_document/);
    assert.doesNotMatch(JSON.stringify([registered,inspected]), /青石路|蓝组/);
    let requests = 0;
    const messages = await runAgent({
      messages:[{role:'user',content:'观察点在哪里？蓝组有多少个样本？'}], signal,
      request: async transcript => {
        if (++requests === 1) return toolCall(wordTool, {datasetId});
        const message = transcript.at(-1)!;
        assert.equal(message.role, 'tool');
        const page: WordPage = JSON.parse(message.content!);
        assert.equal(page.nextOffset, null);
        assert.equal(page.fileIndex, 0);
        assert.equal(page.tableCount, 1);
        const observation = page.text.match(/观察点是(.+?)。/)![1];
        assert.match(page.text,/批次\t样本数/);
        const count = page.text.match(/蓝组\t(\d+)/)![1];
        return {role:'assistant',content:`观察点在${observation}，蓝组有 ${count} 个样本。`};
      },
      execute:(name, args) => executeTool(name, args, signal), changed:async () => {},
    });
    assert.equal(messages.at(-1)?.content, '观察点在青石路，蓝组有 19 个样本。');
    assert.equal(requests, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test('file indexes distinguish Word documents in a folder with other data and identical basenames', async () => {
  function inFolder(file: File, path: string) {
    Object.defineProperty(file, 'webkitRelativePath', {value:path});
    return file;
  }
  const dataset = await importDatasets([
    inFolder(new File(['gene,value'], 'data.csv'), '资料/data.csv'),
    inFolder(docx('报告.docx','甲组独有记录'), '资料/甲/报告.docx'),
    inFolder(docx('报告.docx','乙组独有记录'), '资料/乙/报告.docx'),
  ]);
  const datasetId = dataset.id;
  const {files} = await executeTool('bio_list_dataset_files', {datasetId}, signal) as {files:{index:number;path:string;readTool?:string}[]};
  assert.deepEqual(files.map(file => [file.index,file.path,file.readTool]), [
    [0,'资料/data.csv','bio_read_file'], [1,'资料/甲/报告.docx','bio_read_file'], [2,'资料/乙/报告.docx','bio_read_file'],
  ]);
  await assert.rejects(executeTool(wordTool, {datasetId}, signal), /fileIndex/);
  await assert.rejects(executeTool(wordTool, {datasetId,fileIndex:0}, signal), /清单/);
  await assert.rejects(executeTool(wordTool, {datasetId,fileIndex:null}, signal), /文件索引/);
  await assert.rejects(executeTool(wordTool, {datasetId,fileIndex:1,offset:-1}, signal), /非负整数/);
  await assert.rejects(executeTool(wordTool, {datasetId,fileIndex:1,readingNotes:15}, signal), /阅读笔记/);
  for (const [index, group] of [[1,'甲'],[2,'乙']] as const) {
    const page = await executeTool(wordTool, {datasetId,fileIndex:index}, signal) as WordPage;
    assert.equal(page.path, files[index].path);
    assert.match(page.text, new RegExp(group + '组独有记录'));
    assert.doesNotMatch(page.text, new RegExp((index === 1 ? '乙' : '甲') + '组独有记录'));
  }
});

test('the agent follows advancing cursors past six Word reads and repeated pages still hit the round limit', async () => {
  const dataset = await importDatasets([docx('长文.docx', '观察。'.repeat(12500) + '末尾标记。')]);
  const datasetId = dataset.id;
  let pages = 0;
  const options = {messages:[{role:'user',content:'读到文末'}] as Message[], signal,
    execute:(name: string, args: Record<string,unknown>) => executeTool(name, args, signal), changed:async () => {}};
  const messages = await runAgent({...options, request:async transcript => {
    const previous = transcript.at(-1)!;
    let offset = 0;
    if (previous.role === 'tool') {
      const result: WordPage = JSON.parse(previous.content!);
      pages++;
      if (result.nextOffset === null) {
        assert.match(result.text, /末尾标记。/);
        return {role:'assistant',content:'已读到末尾标记。'};
      }
      assert(result.nextOffset > result.offset);
      offset = result.nextOffset;
    }
    return toolCall(wordTool, {datasetId,offset});
  }});
  assert(pages > 6);
  assert.equal(messages.at(-1)?.content, '已读到末尾标记。');
  let repeated = 0;
  await assert.rejects(runAgent({...options, request:async () => {
    repeated++;
    return toolCall(wordTool, {datasetId,offset:0});
  }}), /本轮工具调用上限/);
  assert.equal(repeated, 8); // First read advances, then six repeated requests and a chance to answer.
});

test('under a small model context, the newest call carries earlier reading notes alongside the final source excerpt', async () => {
  const document = docx('两端数据.docx', '入组样本数为 37 份。' + '访视记录。'.repeat(6800) + '共随访 14 天。');
  const {id: datasetId} = await importDatasets([document]);
  const messages = await runAgent({
    messages:[{role:'user',content:'报告入组样本数和随访天数。'}], signal,
    execute:(name, args) => executeTool(name, args, signal), changed:async () => {},
    request:async transcript => {
      const settings = {provider:'deepseek' as const,key:'test-only',model:'demo',workspace:'',remember:false};
      const {messages:wire} = modelRequestBody(settings, [{role:'system',content:systemPrompt},...transcript], toolDefinitions, undefined, 24_000);
      const latest = wire.at(-1)!;
      if (latest.role === 'user') return toolCall(wordTool, {datasetId});
      assert.equal(latest.role, 'tool');
      const page = JSON.parse(latest.content!) as WordPage;
      assert.equal(Object.hasOwn(page, 'readingNotes'), false);
      const call = wire.at(-2)!.tool_calls![0];
      const args = JSON.parse(call.function.arguments);
      const observed = page.text.match(/入组样本数为 (\d+) 份/);
      const notes = observed ? `入组 ${observed[1]} 份（offset ${page.offset}）` : args.readingNotes;
      if (page.nextOffset !== null) return toolCall(wordTool, {datasetId,offset:page.nextOffset,readingNotes:notes});
      assert(!wire.some(message => message.role === 'tool' && message.content?.includes('入组样本数为')));
      assert.equal(notes, '入组 37 份（offset 0）');
      assert(!page.text.includes(notes));
      assert.match(page.text, /共随访 14 天/);
      return {role:'assistant',content:`${notes}，${page.text.match(/共随访 \d+ 天/)![0]}。`};
    },
  });
  assert.equal(messages.at(-1)?.content, '入组 37 份（offset 0），共随访 14 天。');
});
