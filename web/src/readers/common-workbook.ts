import * as XLSX from 'xlsx';
import type { ReadQuery } from '../file-reading-types';
import {collect, readOffset, selection} from './common-query';

interface Book {
  key: string;
  bytes: Uint8Array;
  names: string[];
  sheet?: {name:string; data:XLSX.WorkSheet};
}
let recent: Book | undefined;

function showCell(cell?: XLSX.CellObject) {
  if (!cell) return '';
  let visible = cell.t === 'z' ? '' : cell.w ?? (cell.v == null ? '' : String(cell.v));
  // Sheet authors sometimes round a numeric value for display. Keep the raw
  // value alongside its display form, including cached formula results.
  if (cell.t === 'n' && typeof cell.v === 'number' && cell.v !== Number(visible)) visible += ' [' + cell.v + ']';
  if (cell.f) return (visible ? visible + ' ' : '') + '[=' + cell.f + ']';
  return visible;
}

export async function workbookQuery(key: string, bytes: Uint8Array | undefined, path: string, q: ReadQuery) {
  if (recent?.key !== key) {
    if (!bytes) return null;
    const magic = String.fromCharCode(...bytes.subarray(0, 4));
    if (/\.(xlsx|xlsm|xlsb|ods)$/i.test(path) && !magic.startsWith('PK') && bytes[0] !== 0xd0) throw new Error('此文件与工作簿格式不符，请检查原文件。');
    if (/\.xls$/i.test(path)) XLSX.set_cptable(await import('xlsx/dist/cpexcel.full.mjs'));
    const {SheetNames} = XLSX.read(bytes, {type:'array', bookSheets:true});
    if (!SheetNames.length) throw new Error('工作簿中没有工作表。');
    recent = {key, bytes, names:SheetNames};
  }
  const book = recent;
  const selected = q.sheet?.trim();
  const name = !selected ? book.names[0] : book.names.includes(selected) ? selected :
    /^[1-9]\d*$/.test(selected) ? book.names[Number(selected) - 1] : undefined;
  if (!name) throw new Error('找不到工作表，可选工作表为 ' + book.names.join('、'));
  if (book.sheet?.name !== name) {
    const workbook = XLSX.read(book.bytes, {type:'array', sheets:[name], dense:true, nodim:true, cellText:true, cellFormula:true, sheetStubs:true, cellHTML:false});
    if (!workbook.Sheets[name]) throw new Error('未能读取所选工作表。');
    book.sheet = {name, data:workbook.Sheets[name]};
  }
  const sheet = book.sheet.data;
  const data = sheet['!data'] as (XLSX.CellObject | undefined)[][] | undefined;
  const used = sheet['!ref'] ? XLSX.utils.decode_range(sheet['!ref']) : undefined;
  const area = selection(q.region);
  if (area.tail) area.first = Math.max(1, (used?.e.r ?? -1) + 2 - (q.limit ?? 1));
  const offset = readOffset(q), header = (data?.[used?.s.r ?? 0] ?? []).map(cell => showCell(cell));
  async function* records() {
    if (!used) return;
    const start = Math.max(used.s.r, area.first - 1, offset);
    for (let r = start; r <= Math.min(used.e.r, area.last - 1); r++) {
      yield {position:r, line:r + 1, part:0, cells:(data?.[r] ?? []).map(cell => showCell(cell))};
    }
  }
  const page = await collect(records(), q, area, path, {table:true, header, sheet:name});
  const sheets = book.names.slice();
  return {...page, sheets, sheet:name, usedRange:sheet['!ref'] ?? '', ...(used ? {lastRow:used.e.r + 1, lastColumn:used.e.c + 1} : {})};
}
