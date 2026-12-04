import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { readDocx } from '../web/src/word-docx';
import { wordSourceFromBlob } from '../web/src/word-content';

const transitional = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const strict = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
const relType = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
const mc = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const p = (value: string) => '<w:p><w:r><w:t>' + value + '</w:t></w:r></w:p>';
const cell = (inner: string) => '<w:tc>' + inner + '</w:tc>';
const mainXml = (body: string, namespace = transitional) => '<w:document xmlns:w="' + namespace + '" xmlns:mc="' + mc + '"><w:body>' + body + '</w:body></w:document>';
const rels = (target: string) => strToU8('<Relationships xmlns="' + pkg + '"><Relationship Id="rId7" Type="' + relType + '" Target="' + target + '"/></Relationships>');
function fixture(body: string) {
  const zip = zipSync({'_rels/.rels':rels('/parts/body.xml'), 'parts/body.xml':strToU8(mainXml(body))});
  return wordSourceFromBlob(new Blob([Uint8Array.from(zip)]));
}

test('DOCX follows the main part and keeps body and table order, cell boundaries, and accepted runs', async () => {
  const paragraph = '<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t xml:space="preserve">研究 A&amp;B </w:t></w:r>'
    + '<w:ins><w:r><w:t>结论</w:t><w:tab/><w:t>α</w:t><w:br/><w:t>后续</w:t></w:r></w:ins>'
    + '<w:del><w:r><w:delText>旧结论</w:delText><w:t>旧结论</w:t></w:r></w:del>'
    + '<w:moveFrom><w:r><w:t>旧位置</w:t></w:r></w:moveFrom><w:r><w:instrText>HYPERLINK</w:instrText></w:r></w:p>';
  const rows = '<w:tr>' + cell('<w:tcPr><w:gridSpan w:val="2"/></w:tcPr>' + p('分组')) + cell(p('数值')) + '</w:tr>'
    + '<w:tr>' + cell(p('A') + p('第二行')) + cell(p('')) + cell(p('12.50')) + '</w:tr>'
    + '<w:tr><w:trPr><w:del/></w:trPr>' + cell(p('删除行')) + '</w:tr>';
  const result = await readDocx(fixture(paragraph + '<w:tbl>' + rows + '</w:tbl>' + p('文末标记')));
  assert.deepEqual(result.blocks, [
    {kind:'paragraph',text:'研究 A&B 结论\tα\n后续'},
    {kind:'table',rows:[['分组','','数值'],['A\n第二行','','12.50']]},
    {kind:'paragraph',text:'文末标记'},
  ]);
});

test('nested tables and alternate markup preserve one visible representation', async () => {
  const inner = '<w:tbl><w:tr>' + cell(p('左')) + cell(p('右')) + '</w:tr></w:tbl>';
  const alternate = '<mc:AlternateContent><mc:Choice Requires="w">' + p('显示') + '</mc:Choice><mc:Fallback>' + p('显示') + '</mc:Fallback></mc:AlternateContent>';
  const result = await readDocx(fixture('<w:tbl><w:tr>' + cell(p('标题') + inner + p('结尾')) + '</w:tr></w:tbl>' + alternate));
  assert.deepEqual(result.blocks,[{kind:'table',rows:[['标题\n左\t右\n结尾']]},{kind:'paragraph',text:'显示'}]);
});

test('reads strict WordprocessingML with UTF-16 and retains the end of long documents', async () => {
  const xml = mainXml(p('长'.repeat(18000) + '终点🧬'), strict);
  const bytes = Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(xml,'utf16le')]);
  const zip = zipSync({'_rels/.rels':rels('document.xml'),'document.xml':bytes});
  const result = await readDocx(wordSourceFromBlob(new Blob([Uint8Array.from(zip)])));
  assert.deepEqual(result.blocks,[{kind:'paragraph',text:'长'.repeat(18000) + '终点🧬'}]);
});

test('reads ranged ZIP parts without touching a large embedded picture', async () => {
  const media = 'word/media/image1.png';
  const image = new Uint8Array(3 * 1024 * 1024);
  const zip = zipSync({[media]:[image,{level:0}], '_rels/.rels':rels('word/document.xml'), 'word/document.xml':strToU8(mainXml(p('指定文字'))) });
  const startOfImage = 30 + media.length;
  const result = await readDocx({
    size:zip.byteLength,
    async read(start,end) {
      assert(start >= startOfImage + image.length || end <= startOfImage, 'read image bytes');
      return Uint8Array.from(zip.subarray(start,end));
    },
  });
  assert.deepEqual(result.blocks,[{kind:'paragraph',text:'指定文字'}]);
});

test('empty, incompatible, encrypted, and cancelled documents report their actual state', async () => {
  assert.deepEqual(await readDocx(fixture('<w:p><w:r><w:drawing/></w:r></w:p>')), {blocks:[]});
  const invalid = zipSync({'_rels/.rels':rels('sheet.xml'),'sheet.xml':strToU8('<workbook/>')});
  await assert.rejects(readDocx(wordSourceFromBlob(new Blob([Uint8Array.from(invalid)]))), /Word 文档格式/);
  await assert.rejects(readDocx(wordSourceFromBlob(new Blob([new Uint8Array([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1])]))), /加密/);
  await assert.rejects(readDocx(fixture(p('完整')), AbortSignal.abort()), {name:'AbortError'});
});
