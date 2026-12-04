import type { ReadQuery, ReadResult } from '../file-reading-types';
import type { SourceRecord } from './common-stream';

export interface Selection {
  first: number;
  last: number;
  left?: number;
  right?: number;
  char?: number;
  tail?: boolean;
}

export function columnLetter(index: number) {
  let code = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) code = String.fromCharCode(65 + (n - 1) % 26) + code;
  return code;
}
function columnNumber(value: string) {
  if (!/^[a-z]{1,5}$/i.test(value)) return -1;
  return [...value.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
}
export function columnIndex(request: string, header: string[]) {
  const number = /^[1-9]\d*$/.test(request) ? Number(request) - 1 : undefined;
  if (number !== undefined && Number.isSafeInteger(number)) return number;
  const named = header.indexOf(request);
  if (named !== -1) {
    if (header.lastIndexOf(request) !== named) throw new Error('该列名在表头中重复，请使用列序号或 Excel 单元格范围。');
    return named;
  }
  const index = columnNumber(request);
  if (index < 0) throw new Error('找不到指定列，请使用原始列名、列字母或从 1 开始的列序号。');
  return index;
}
export function selection(region?: string): Selection {
  if (!region?.trim()) return {first:1, last:Infinity};
  const raw = region.trim().replace(/\$/g, '');
  if (/^(tail|last|末行|最后一行)$/i.test(raw)) return {first:1, last:Infinity, tail:true};
  const rows = /^(?:L)?([1-9]\d*)(?:\s*[:-]\s*(?:L)?([1-9]\d*))?$/i.exec(raw);
  if (rows) {
    const first = Number(rows[1]), last = Number(rows[2] ?? rows[1]);
    if (Number.isSafeInteger(last) && first <= last) return {first, last};
  }
  const cells = /^([a-z]+)([1-9]\d*)(?::([a-z]+)([1-9]\d*))?(?:@(\d+))?$/i.exec(raw);
  if (cells) {
    const first = Number(cells[2]), last = Number(cells[4] ?? cells[2]);
    const left = columnNumber(cells[1]), right = columnNumber(cells[3] ?? cells[1]);
    const char = cells[5] === undefined ? undefined : Number(cells[5]);
    if (Number.isSafeInteger(last) && first <= last && left >= 0 && left <= right &&
        (char === undefined || (Number.isSafeInteger(char) && first === last && left === right))) {
      return {first, last, left, right, char};
    }
  }
  throw new Error('位置格式无效。可使用 17、17:24、tail，表格也可用 B17 或 A3:C20。');
}
export function readLimit(q: ReadQuery) {
  const value = q.limit ?? (q.action === 'inspect' ? 6 : 24);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('每次读取的行数应当是正整数。');
  return value;
}

export function readOffset(q: ReadQuery) {
  const value = q.offset ?? 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('续读位置应当是非负整数。');
  return value;
}

function tsv(value: string) {
  return /["\t\r\n]/.test(value) ? '"' + value.replaceAll('"','""') + '"' : value;
}
const pageCharacters = 12_000;

export async function collect(records: AsyncIterable<SourceRecord>, q: ReadQuery, area: Selection, path: string,
  options: { table?: boolean; header?: string[]; sheet?: string } = {}): Promise<ReadResult> {
  const start = readOffset(q), limit = readLimit(q);
  const needle = q.query?.toLowerCase();
  if (q.action === 'search' && !needle) throw new Error('请输入要在文件中搜索的文字。');
  const column = q.column ? columnIndex(q.column, options.header ?? []) : undefined;
  const left = column ?? area.left ?? 0, right = column ?? area.right;
  const lines: string[] = [];
  let nextOffset: number | null = null, first = 0, last = 0, length = 0;
  let previousLine = 0, previousSuffix = '', continuation: string | undefined, followingRegion: string | undefined;
  const location = options.sheet ? path + ' / ' + options.sheet : path;
  for await (const record of records) {
    if (record.line > area.last) break;
    if (record.line < area.first || (record.position < start && (!needle || options.table))) continue;
    const cells = options.table ? record.cells.slice(left, right === undefined ? undefined : right + 1) : record.cells;
    let value = options.table ? cells.map(tsv).join('\t') : cells[0] ?? '';
    if (needle) {
      const suffix = previousLine === record.line && record.part > 0 ? previousSuffix : '';
      previousLine = record.line;
      previousSuffix = (suffix + value).slice(-(Math.max(needle.length - 1, 1)));
      if (!(suffix + value).toLowerCase().includes(needle)) continue;
      if (suffix && !value.toLowerCase().includes(needle)) value = suffix + value;
    }
    if (record.position < start) continue;
    if (lines.length && (lines.length >= limit || length + value.length > pageCharacters)) { nextOffset = record.position; break; }
    let label = '第 ' + record.line + ' 行';
    if (record.part) label += '（续 ' + (record.part + 1) + '）';
    if (options.table && right !== undefined && left === right) label += ' [' + columnLetter(left) + record.line + ']';
    if (area.char !== undefined && cells.length === 1 && options.table) value = cells[0].slice(area.char);
    if (value.length > pageCharacters && options.table && needle) {
      const hit = cells.findIndex(cell => cell?.toLowerCase().includes(needle));
      if (hit >= 0) {
        const cell = cells[hit], match = cell.toLowerCase().indexOf(needle);
        const begin = Math.max(0, match - 160);
        const end = Math.min(cell.length, match + needle.length + 240);
        value = '[' + columnLetter(left + hit) + record.line + '] ' + (begin ? '…' : '') +
          cell.slice(begin,end) + (end < cell.length ? '…' : '');
      }
    }
    if (value.length > pageCharacters && options.table) {
      // Wide rows remain individually addressable by column letter. Oversized cells
      // can be read to the end through the returned character offset.
      if (left === right || cells.length === 1) {
        const char = area.char ?? 0;
        const cell = cells[0] ?? '';
        let end = Math.min(cell.length, char + pageCharacters);
        if (end < cell.length && cell.charCodeAt(end - 1) >= 0xd800 && cell.charCodeAt(end - 1) <= 0xdbff) end--;
        value = cell.slice(char, end);
        if (end < cell.length) continuation = columnLetter(left) + record.line + '@' + end;
      } else {
        let fits = 0, used = 0;
        for (const cell of cells) {
          if (used + tsv(cell).length + 1 > pageCharacters) break;
          fits++;
          used += tsv(cell).length + 1;
        }
        if (fits) {
          value = cells.slice(0, fits).map(tsv).join('\t');
          continuation = columnLetter(left + fits) + record.line + ':' + columnLetter(left + cells.length - 1) + record.line;
        } else {
          const cell = cells[0] ?? '';
          const split = cell.charCodeAt(pageCharacters - 1);
          const end = Math.min(cell.length, split >= 0xd800 && split <= 0xdbff ? pageCharacters - 1 : pageCharacters);
          value = cell.slice(0,end);
          followingRegion = columnLetter(left + 1) + record.line + ':' + columnLetter(left + cells.length - 1) + record.line;
          continuation = end < cell.length ? columnLetter(left) + record.line + '@' + end : followingRegion;
        }
      }
    }
    first ||= record.line;
    last = record.line;
    lines.push(label + '\t' + value);
    length += label.length + value.length + 2;
    if (continuation) break;
  }
  const suffix = first ? ' / 第 ' + first + (last === first ? '' : '–' + last) + ' 行' : '';
  const note = continuation ? '\n本行还有内容，请使用返回的 nextRegion 继续。' : '';
  return {text:lines.length ? lines.join('\n') + note : needle ? '所选范围内未找到匹配文字。' : '所选范围内没有记录。',
    location:location + suffix, nextOffset, ...(continuation ? {nextRegion:continuation} : {}), ...(followingRegion ? {followingRegion} : {}),
    ...(options.table && options.header?.length ? {header:options.header.slice(left,Math.min(right === undefined ? Infinity : right + 1, left + 64)).map(s => s.slice(0,128))} : {})};
}
