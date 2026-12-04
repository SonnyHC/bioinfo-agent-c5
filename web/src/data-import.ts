import { fileChunk, fileManifestPage, FILE_CHUNK_BYTES, read, saveDatasetFiles } from './storage';
import { inspectLocalTable, localTablePreviewBytes } from './local-table';
import { formatLabel } from './file-format';
import type { Dataset, DatasetFile, ImportProgress, TableDataset } from './types';

const MANIFEST_PAGE = 128;
type LegacyTable = Omit<TableDataset, 'format' | 'fileCount' | 'bytes'> & {file: Blob};
export type StoredDataset = Dataset | LegacyTable;

export function publicDataset(record: StoredDataset): Dataset {
  if (!('file' in record)) {
    if (record.kind === 'raw' && record.fileCount === 1 && record.format === '原始文件') {
      return { ...record, format: formatLabel(record.name) ?? record.format };
    }
    return record;
  }
  const { file, ...profile } = record;
  return { ...profile, kind:'table', bytes:file.size, fileCount:1, format: extension(profile.name ?? '') || '表格' };
}

function extension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toUpperCase();
}

function relativePath(file: File): string {
  const path = file.webkitRelativePath || file.name;
  if (/[\\\x00]/.test(path) || /^[A-Za-z]:\//.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`文件路径无效，请检查文件名：${path}`);
  }
  return path;
}

function fileName(path: string) { return path.substring(path.lastIndexOf('/') + 1); }
function parent(path: string) { return path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : ''; }

const formats: [RegExp, string][] = [
  [/\.h5ad$/, 'AnnData（H5AD）'], [/\.h5seurat$/, 'h5Seurat'], [/\.loom$/, 'Loom'],
  [/(?:^|\/)(?:filtered|raw)_(?:feature|gene)_bc_matri(?:x|ces).*\.h5$/, '10x HDF5 表达矩阵'],
  [/\.(?:fastq|fq)$/, 'FASTQ 测序数据'], [/\.(?:fasta|fa|fna|faa)$/, 'FASTA 序列'],
  [/\.(?:bam|bai|cram|crai|sam)$/, '序列比对文件'], [/\.(?:vcf|bcf)$/, '变异数据'],
  [/\.(?:bed|bedgraph|bw|bigwig|bigbed|gff3?|gtf)$/, '基因组注释或轨道'],
  [/\.mtx$/, 'Matrix Market 稀疏矩阵'], [/\.(?:rds|rdata|rda)$/, 'R 数据对象'],
  [/\.(?:h5|hdf5)$/, 'HDF5'], [/\.(?:csv|tsv|xlsx|xls)$/, '表格文件'],
  [/\.(?:zip|tar|tgz|7z|bz2|xz|zst)$/, '压缩文件'], [/\.(?:tiff?|png|jpe?g|svs)$/, '图像'],
];

function formatFor(paths: string[]): string {
  // Infer format from filenames. Register components separately for each directory
  // so two incomplete matrices in different samples cannot form a complete MEX.
  const mex = new Map<string, Set<string>>();
  const matrices = new Set<string>();
  const spatial = new Set<string>();
  const labels = new Set<string>();
  let zarr = false;
  for (const original of paths) {
    const path = original.toLowerCase().replace(/\.(?:bgzf?|gz)$/, '');
    const dir = parent(path);
    const name = fileName(path);
    if (/^(?:matrix\.mtx|features\.tsv|genes\.tsv|barcodes\.tsv)$/.test(name)) {
      const parts = mex.get(dir) ?? new Set<string>();
      parts.add(name);
      mex.set(dir, parts);
    }
    if (/^(?:filtered|raw)_(?:feature|gene)_bc_matri(?:x|ces).*\.h5$/.test(name)) matrices.add(dir);
    if (fileName(dir) === 'spatial' && /^(?:tissue_positions(?:_list)?\.(?:csv|parquet)|tissue_(?:hires|lowres)_image\.png|scalefactors_json\.json)$/.test(name)) {
      spatial.add(parent(dir));
    }
    if (/(?:^|\/)[^/]+\.zarr\//.test(path) || /^(?:zarr\.json|\.zgroup)$/.test(name)) zarr = true;
    labels.add(formats.find(([pattern]) => pattern.test(path))?.[1] || formatLabel(original) || '原始文件');
  }
  let completeMex = false;
  for (const [dir, parts] of mex) {
    if (parts.has('matrix.mtx') && parts.has('barcodes.tsv') && (parts.has('features.tsv') || parts.has('genes.tsv'))) {
      completeMex = true;
      matrices.add(dir);
      if (/^(?:filtered|raw)_(?:gene|feature)_bc_matri(?:x|ces)$/.test(fileName(dir))) matrices.add(parent(dir));
    }
  }
  if ([...spatial].some(dir => matrices.has(dir))) return '10x Visium 空间转录组';
  if (completeMex) return '10x 单细胞表达矩阵（MEX）';
  if (zarr) return 'Zarr 数据集';
  if (labels.size === 1) return labels.values().next().value!;
  return '多文件数据集';
}

export async function importDatasets(files: readonly File[], options: {
  signal?: AbortSignal; onProgress?: (progress: ImportProgress) => void;
} = {}): Promise<Dataset> {
  if (!files.length) throw new Error('请选择数据文件或包含文件的文件夹。');
  const {signal, onProgress} = options;
  signal?.throwIfAborted();
  const manifest = files.map((file, index) => ({index, path:relativePath(file), size:file.size}));
  const paths = new Set(manifest.map(file => file.path));
  if (paths.size !== files.length) throw new Error('这批文件中有重复路径，请从上一级文件夹选择以保留目录结构。');
  for (const path of paths) {
    for (let dir = parent(path); dir; dir = parent(dir)) {
      if (paths.has(dir)) throw new Error(`文件与文件夹重名：${dir}`);
    }
  }
  const first = files[0];
  const root = manifest[0].path.split('/')[0];
  const folder = manifest.every(item => item.path.startsWith(root + '/'));
  const name = folder ? root : files.length === 1 ? first.name : `${first.name} 等 ${files.length} 个文件`;
  const bytes = files.reduce((sum, file) => sum + file.size, 0);
  const base = {id:crypto.randomUUID(), createdAt:new Date().toISOString(), name, bytes, fileCount:files.length};
  const warnings: string[] = [];
  let dataset: Dataset = { ...base, kind:'raw', format:formatFor([...paths]), warnings };
  // Folder imports retain their structure even when a folder contains one small table.
  if (!folder && files.length === 1 && /\.(?:csv|tsv|xlsx)$/i.test(first.name) && first.size > 0 && bytes <= localTablePreviewBytes) {
    try {
      const profile = await inspectLocalTable(first);
      dataset = { ...base, ...profile, kind:'table', format:extension(first.name) };
    } catch (error) {
      warnings.push(`快速统计预览提示：${error instanceof Error ? error.message : String(error)} 可在文件清单按行列查看原值。`);
    }
  }
  signal?.throwIfAborted();
  await saveDatasetFiles(dataset, files, manifest, signal, onProgress);
  return dataset;
}

export async function listDatasetFiles(id: string, offset = 0, limit = MANIFEST_PAGE): Promise<{files:DatasetFile[];total:number}> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('文件清单页码无效。');
  }
  const record = await read<StoredDataset>('datasets', id);
  if ('file' in record) {
    return { files:offset === 0 ? [{index:0,path:record.name,size:record.file.size}] : [], total:1 };
  }
  const files = await fileManifestPage(id, offset, Math.min(limit, MANIFEST_PAGE));
  return {files, total:record.fileCount};
}

export async function* iterateDatasetFiles(id: string): AsyncGenerator<DatasetFile> {
  let offset = 0;
  while (true) {
    const {files, total} = await listDatasetFiles(id, offset);
    yield* files;
    offset += files.length;
    if (offset >= total) return;
    if (!files.length) throw new Error('本地数据缺少文件清单，请重新导入。');
  }
}

export async function* readDatasetFileChunks(id: string, entry: DatasetFile): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const record = await read<StoredDataset>('datasets', id);
  for (let offset = 0; offset < entry.size; offset += FILE_CHUNK_BYTES) {
    const chunk = 'file' in record ? record.file.slice(offset, offset + FILE_CHUNK_BYTES)
      : await fileChunk(id, entry.index, offset / FILE_CHUNK_BYTES);
    if (chunk.size !== Math.min(FILE_CHUNK_BYTES, entry.size - offset)) throw new Error('本地文件长度异常，请重新导入。');
    yield new Uint8Array(await chunk.arrayBuffer());
  }
}
