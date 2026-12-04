export interface WordSource {
  size: number;
  /** Read bytes in [start, end). */
  read(start: number, end: number): Promise<Uint8Array<ArrayBuffer>>;
}

export type WordBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'table'; rows: string[][] };

export interface WordContent {
  blocks: WordBlock[];
}

export function wordSourceFromBlob(blob: Blob): WordSource {
  return {
    size: blob.size,
    async read(start, end) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > blob.size) {
        throw new Error('Word 文件的读取范围无效。');
      }
      return new Uint8Array(await blob.slice(start, end).arrayBuffer());
    },
  };
}

export function isWordFile(path: string): boolean {
  return /\.docx?$/i.test(path);
}
