import { SaxesParser, type SaxesTagNS } from 'saxes';
import type { WordBlock, WordContent, WordSource } from './word-content';
import { openDocxParts } from './word-docx-archive';

const wordNamespaces = new Set(['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main']);
const packageNamespaces = new Set(['http://schemas.openxmlformats.org/package/2006/relationships', 'http://purl.oclc.org/ooxml/package/relationships']);
const officeDocumentTypes = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument', 'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument']);
const mcNamespace = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

async function mainPart(parts: Awaited<ReturnType<typeof openDocxParts>>) {
  if (!parts.has('_rels/.rels')) return 'word/document.xml';
  let main: string | undefined;
  const parser = new SaxesParser({xmlns:true});
  parser.on('opentag', tag => {
    if (!packageNamespaces.has(tag.uri) || tag.local !== 'Relationship' || !officeDocumentTypes.has(tag.attributes.Type?.value)) return;
    const target = tag.attributes.Target?.value;
    if (main || !target || tag.attributes.TargetMode?.value === 'External' || /[\\?#]|^[a-z][\w+.-]*:|^\/\//i.test(target)) {
      throw new Error('DOCX 的正文关联无效，请在 Word 中重新保存。');
    }
    const segments: string[] = [];
    for (const segment of target.split('/')) {
      if (segment === '..') {
        if (!segments.length) throw new Error('DOCX 的正文路径无效。');
        segments.pop();
      } else if (segment && segment !== '.') segments.push(segment);
    }
    main = segments.join('/');
  });
  await parts.parse('_rels/.rels', parser, 2);
  if (!main) throw new Error('DOCX 没有正文关联，请在 Word 中重新保存。');
  return main;
}

interface TableState {
  rows: string[][];
  row?: { cells: string[]; before: number; after: number; deleted: boolean };
  cell?: { paragraphs: string[]; span: number; deleted: boolean };
}

function gridColumns(tag: SaxesTagNS): number {
  const attribute = Object.values(tag.attributes).find(item => item.local === 'val' && wordNamespaces.has(item.uri));
  const value = Number(attribute?.value);
  if (!Number.isSafeInteger(value) || value < 0 || value > 1024) throw new Error('Word 表格的跨列宽度超出可读范围。');
  return value;
}

function documentParser(blocks: WordBlock[]) {
  const parser = new SaxesParser({xmlns:true});
  const elements: string[] = [];
  const tables: TableState[] = [];
  const paragraphs: string[][] = [];
  const alternatives: {chosen:boolean}[] = [];
  let body = false;
  let foundBody = false;
  let ignoredDepth = 0;
  let cellCount = 0;
  const put = (value: string) => { paragraphs.at(-1)?.push(value); };
  parser.on('opentag', tag => {
    const name = wordNamespaces.has(tag.uri) ? tag.local : tag.uri === mcNamespace ? 'mc:' + tag.local : '';
    const parent = elements.at(-1);
    elements.push(name);
    const depth = elements.length;
    if (depth > 256) throw new Error('DOCX 正文的 XML 嵌套过深。');
    if (depth === 1 && name !== 'document') throw new Error('该文件的正文不是 Word 文档格式。');
    if (name === 'body' && depth === 2) body = foundBody = true;
    if (!body || ignoredDepth) return;

    if (name === 'mc:AlternateContent') alternatives.push({ chosen: false });
    if (parent === 'mc:AlternateContent' && (name === 'mc:Choice' || name === 'mc:Fallback')) {
      const alternate = alternatives.at(-1)!;
      if (alternate.chosen) { ignoredDepth = depth; return; }
      alternate.chosen = true;
    }
    const table = tables.at(-1);
    if (name === 'del' || name === 'moveFrom') {
      if (parent === 'trPr' && table?.row) table.row.deleted = true;
      ignoredDepth = depth;
      return;
    }
    if (name === 'tbl') tables.push({rows:[]});
    else if (name === 'tr' && table) table.row = {cells:[], before:0, after:0, deleted:false};
    else if (name === 'tc' && table?.row) table.cell = {paragraphs:[], span:1, deleted:false};
    else if (name === 'cellDel' && parent === 'tcPr' && table?.cell) table.cell.deleted = true;
    else if (name === 'gridSpan' && parent === 'tcPr' && table?.cell) table.cell.span = Math.max(1, gridColumns(tag));
    else if (name === 'gridBefore' && parent === 'trPr' && table?.row) table.row.before = gridColumns(tag);
    else if (name === 'gridAfter' && parent === 'trPr' && table?.row) table.row.after = gridColumns(tag);
    else if (name === 'p') paragraphs.push([]);
    else if (parent === 'r') {
      if (name === 'tab' || name === 'ptab') put('\t');
      else if (name === 'br' || name === 'cr') put('\n');
      else if (name === 'noBreakHyphen') put('\u2011');
      else if (name === 'softHyphen') put('\u00ad');
    }
  });
  function text(value: string) {
    if (body && !ignoredDepth && elements.at(-1) === 't' && elements.at(-2) === 'r') put(value);
  }
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    const depth = elements.length;
    const name = elements.pop();
    if (ignoredDepth) {
      if (ignoredDepth === depth) ignoredDepth = 0;
      return;
    }
    if (!body) return;
    const table = tables.at(-1);
    if (name === 'p') {
      const value = paragraphs.pop()!.join('');
      if (paragraphs.length) put('\n' + value + '\n');
      else if (table?.cell) table.cell.paragraphs.push(value);
      else if (value.trim()) blocks.push({kind:'paragraph',text:value});
    } else if (name === 'tc' && table?.cell && table.row) {
      if (!table.cell.deleted) {
        if (table.row.cells.length + table.cell.span > 1024) throw new Error('Word 表格的单行宽度超过 1024 列。');
        table.row.cells.push(table.cell.paragraphs.join('\n'));
        for (let i = 1; i < table.cell.span; i++) table.row.cells.push('');
      }
      table.cell = undefined;
    } else if (name === 'tr' && table?.row) {
      const {cells, before, after, deleted} = table.row;
      if (!deleted) {
        const width = before + cells.length + after;
        if (width > 1024) throw new Error('Word 表格的单行宽度超过 1024 列。');
        cellCount += width;
        if (cellCount > 2_000_000) throw new Error('Word 正文表格超过 200 万个单元格，请拆分表格后读取。');
        table.rows.push([...Array<string>(before).fill(''), ...cells, ...Array<string>(after).fill('')]);
      }
      table.row = undefined;
    } else if (name === 'tbl') {
      const {rows} = tables.pop()!;
      if (rows.some(row => row.some(value => value.trim()))) {
        const outerCell = tables.at(-1)?.cell;
        if (outerCell) outerCell.paragraphs.push(rows.map(row => row.join('\t')).join('\n'));
        else blocks.push({kind:'table',rows});
      }
    } else if (name === 'mc:AlternateContent') alternatives.pop();
    else if (name === 'body' && depth === 2) body = false;
  });
  parser.on('end', () => { if (!foundBody) throw new Error('DOCX 中缺少 Word 正文。'); });
  return parser;
}

export async function readDocx(source: WordSource, signal?: AbortSignal): Promise<WordContent> {
  const parts = await openDocxParts(source, signal);
  const name = await mainPart(parts);
  const blocks: WordBlock[] = [];
  await parts.parse(name, documentParser(blocks), 128);
  return {blocks};
}
