export type ChartKind = 'box' | 'violin' | 'scatter' | 'histogram' | 'bar' | 'heatmap';
export type DataRow = Record<string, string | number | null>;

interface DatasetInfo {
  id: string;
  name: string;
  createdAt: string;
  bytes: number;
  fileCount: number;
  format: string;
  warnings: string[];
}

export interface TableDataset extends DatasetInfo {
  kind?: 'table';
  rows: number;
  columns: { name: string; type: 'number' | 'string'; missing: number }[];
  preview: DataRow[];
  sha256: string;
}

export interface RawDataset extends DatasetInfo {
  kind: 'raw';
}

export type Dataset = TableDataset | RawDataset;

export interface DatasetFile {
  index: number;
  path: string;
  size: number;
}

export interface ImportProgress {
  loadedBytes: number;
  totalBytes: number;
  completedFiles: number;
  totalFiles: number;
}

export interface PlotConfig {
  chart: ChartKind;
  layout: 'long' | 'wide';
  x: string;
  y: string;
  group: string;
  valueColumns: string[];
  missing: 'error' | 'drop';
  title: string;
  xLabel: string;
  yLabel: string;
}

export interface Plan extends Partial<PlotConfig> {
  id: string;
  datasetId: string;
  chart: ChartKind;
  status: 'draft' | 'approved';
  preview: DataRow[];
  outputColumns: string[];
  inputRows: number;
  outputRows: number;
  droppedRows: number;
  steps: string[];
  warnings: string[];
  createdAt: string;
}

export interface Run {
  id: string;
  planId: string;
  datasetId: string;
  status: 'completed' | 'failed';
  createdAt: string;
  artifacts: { name: string; url: string }[];
  summary: { rows: number; groups?: number };
  error?: string;
}

export interface ServiceStatus {
  version: string;
  pythonReady: boolean;
  mode: 'browser';
  maxUploadMB: number;
}
