import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import * as XLSX from 'xlsx';
import 'fake-indexeddb/auto';
import {readCommon} from '../web/src/readers/common';
import type {FileSource} from '../web/src/file-reading-types';

function source(name:string, content:string|Uint8Array, calls?:[number,number][]): FileSource {
  const buf = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return {name, path:'实验/'+name, size:buf.byteLength, cacheKey:crypto.randomUUID(),
    async read(start,end) { calls?.push([start,end]); return Uint8Array.from(buf.subarray(start,end)); }};
}

test('TXT, Markdown, R, logs, JSON and XML preserve document lines and search hits; tail works without an extension restriction', async () => {
  for (const filename of ['说明.txt','记录.md','处理.R','运行.log','配置.json','流程.xml','README']) {
    const f = source(filename,'首页\r\n原文 17.620\n最后的记录。');
    assert.match((await readCommon(f,{action:'search',query:'17.620'})).text,/第 2 行\t原文 17\.620/);
    const last = await readCommon(f,{region:'tail'});
    assert.match(last.location,/第 3 行/);
    assert.match(last.text,/最后的记录。/);
  }
});

test('CSV preserves duplicate and empty headers, literal formula-like data, interior empty cells and quoted record newlines', async () => {
  const f = source('原始.csv', '样本,值,值,,方向\r\n' +
    Array.from({length:20},(_,i) => [String(i+1),'"a""b,行\n内"', i+1===16?'17.620':'5.02','', '-'].join(',')).join('\r\n'));
  const item = await readCommon(f,{region:'C17'});
  assert.match(item.text,/\[C17\]\t17\.620/);
  const search = await readCommon(f,{action:'search',query:'17.620'});
  assert.match(search.location,/第 17 行/);
  assert.match(search.text,/"a""b,行\n内"/);
  assert.match(search.text,/\t\t-$/);
  assert.match((await readCommon(f,{column:'方向',region:'17'})).text,/\[E17\]\t-$/);
  await assert.rejects(readCommon(f,{column:'值',region:'17'}),/重复/);
});

test('UTF-16 BOM and GBK input, wide TSV 101st column, and distinct newline conventions', async () => {
  const utf16 = Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from('名字\r甲\r乙','utf16le')]);
  assert.match((await readCommon(source('内容.txt',utf16),{region:'2'})).text,/甲/);
  const gbk = source('编码.txt',new Uint8Array([0xd6,0xd0,0xce,0xc4,10,0x41,0x42,0x43]));
  assert.match((await readCommon(gbk,{})).text,/中文/);
  const f = source('宽表.tsv', Array.from({length:101},(_,i)=>'c'+i).join('\t')+'\n'+Array.from({length:101},(_,i)=>i === 100 ? 'TARGET' : '1').join('\t'));
  assert.match((await readCommon(f,{column:'c100',region:'2'})).text,/\[CW2\]\tTARGET/);
});

test('range reads and sparse indexes resume a large source without rescanning earlier bytes', async () => {
  const calls:[number,number][]=[];
  const f = source('many.txt', Array.from({length:85_000},(_,i)=> '记录-'+i+'-ABCDEFG').join('\n'),calls);
  const end=await readCommon(f,{region:'tail'});
  assert.match(end.text,/第 85000 行\t记录-84999-ABCDEFG/);
  calls.length=0;
  const page=await readCommon(f,{region:'84001:84003',limit:2});
  assert.match(page.text,/第 84001 行\t记录-84000/);
  assert.equal(page.nextOffset,84002);
  assert(calls.length < 4);
  assert(calls.every(([a,b])=>a > f.size * 0.9 && b-a <= 65_536));
});

test('long single-line structured text is fully pageable and a search can cross fragment boundaries', async () => {
  const text = 'A'.repeat(2998)+'🧬关键词'+'B'.repeat(6001);
  const f = source('single.json',text);
  let offset = 0, reconstructed='';
  for (;;) {
    const page = await readCommon(f,{offset,limit:1});
    reconstructed += page.text.slice(page.text.indexOf('\t')+1);
    if (page.nextOffset == null) break;
    offset = page.nextOffset;
  }
  assert.equal(reconstructed,text);
  assert.match((await readCommon(f,{action:'search',query:'🧬关键词'})).text,/🧬关键词/);
});

test('independently generated XLSX and real BIFF8 expose Excel sheet order, named columns, coordinates, and cached formulas', async () => {
  const existing = source('Python生成.xlsx',await readFile(new URL('./fixtures/desktop-inspection.xlsx',import.meta.url)));
  const checked = await readCommon(existing,{sheet:'实验记录',region:'B2'});
  assert.match(checked.text,/\[B2\]\t12/);
  assert.deepEqual(checked.sheets,['实验记录','忽略此表']);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['首页'],['A']]),'概览');
  const second = XLSX.utils.aoa_to_sheet([['姓名','测量'],['蓝组',17.62],['乙组',8],['计算',25.62]]);
  second.B4.f = 'SUM(B2:B3)';
  XLSX.utils.book_append_sheet(wb,second,'结果');
  for (const bookType of ['xlsx','biff8'] as const) {
    const f=source('验收.'+(bookType==='biff8'?'xls':'xlsx'),XLSX.write(wb,{bookType,type:'buffer'}));
    const page=await readCommon(f,{sheet:'2',region:'B2'});
    assert.equal(page.sheet,'结果');
    assert.match(page.location,/结果 \/ 第 2 行/);
    assert.match(page.text,/\[B2\]\t17\.62/);
    const found=await readCommon(f,{sheet:'结果',column:'测量',action:'search',query:'17.62'});
    assert.match(found.text,/\[B2\]\t17\.62/);
    assert.match((await readCommon(f,{sheet:'结果',region:'B4'})).text,/25\.62/);
    if (bookType==='xlsx') assert.match((await readCommon(f,{sheet:'结果',region:'B4'})).text,/SUM\(B2:B3\)/);
    await assert.rejects(readCommon(f,{sheet:'不存在'}),/概览、结果/);
  }
});

test('a long cell can be searched near its end and continued without a stuck range',async () => {
  const f = source('large.csv', '备注,数值\n' + '甲'.repeat(13100) + '终点关键字,17.620');
  const first = await readCommon(f,{region:'2'});
  assert.equal(first.nextRegion,'A2@12000');
  const rest = await readCommon(f,{region:String(first.nextRegion)});
  assert.match(rest.text,/终点关键字/);
  assert.match((await readCommon(f,{query:'终点关键字'})).text,/\[A2\].*终点关键字/);
  assert.match((await readCommon(f,{region:String(first.followingRegion)})).text,/17\.620/);
});

test('a library text file restores its byte checkpoints from IndexedDB after in-memory eviction',async () => {
  const calls:[number,number][] = [];
  const f=source('index.txt','sample and a value\n'.repeat(20_001)+'last record',calls);
  const scope=crypto.randomUUID();
  const last=await readCommon(f,{region:'tail'},undefined,scope);
  assert.match(last.text,/last record/);
  for (let i=0; i<33; ++i) await readCommon(source('one.txt','a'),{});
  calls.length=0;
  const restored=await readCommon({...f},{region:'20000'},undefined,scope);
  assert.match(restored.text,/第 20000 行/);
  assert(calls.length && calls.every(([start])=>start>f.size*0.95));
});
