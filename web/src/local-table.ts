import type { DataRow } from './types';

export interface TableProfile {
  rows: number;
  columns: { name: string; type: 'number' | 'string'; missing: number }[];
  preview: DataRow[];
  warnings: string[];
  sha256: string;
}

// Larger files stay in the same local data library and can be analyzed by a script.
export const localTablePreviewBytes = 8 * 1024 * 1024;

export async function inspectLocalTable(file: File): Promise<TableProfile> {
  if (file.size > localTablePreviewBytes) throw new Error('此表格适合在桌面端使用 R 或 Python 查看。');
  const extension = /\.(csv|tsv|xlsx)$/i.exec(file.name)?.[0].toLowerCase();
  if (!extension) throw new Error('请选择表格进行字段预览。');
  const { inspectTable } = await import('../../desktop/table-profile.mjs');
  const buffer = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  const sha256 = Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
  return inspectTable(new Uint8Array(buffer), extension, sha256);
}
