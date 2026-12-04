export interface FileSource {
  name: string;
  path: string;
  size: number;
  cacheKey?: string;
  read(start: number, end: number): Promise<Uint8Array<ArrayBuffer>>;
}

export interface ReadQuery {
  action?: 'inspect' | 'read' | 'search';
  offset?: number;
  limit?: number;
  query?: string;
  sheet?: string;
  column?: string;
  region?: string;
  member?: string;
  includeImage?: boolean;
}

export interface ReadResult {
  text: string;
  location: string;
  nextOffset?: number | null;
  imageDataUrl?: string;
  [key: string]: unknown;
}

export interface ReaderEntry { path: string; size: number }
export interface DesktopReader {
  begin(dataset: string, file: ReaderEntry): Promise<string | null>;
  append(token: string, offset: number, bytes: Uint8Array): Promise<void>;
  finish(token: string): Promise<void>;
  discard(token: string): Promise<void>;
  query(dataset: string, path: string, kind: string, options: ReadQuery, request: string): Promise<ReadResult>;
  member(dataset:string, path:string, member:string, request:string):Promise<{size:number}>;
  memberRange(dataset:string, path:string, member:string, start:number,end:number):Promise<Uint8Array>;
  copyInput(session:string,chat:string,dataset:string,entry:ReaderEntry):Promise<void>;
  cancel(request: string): Promise<void>;
  remove(dataset: string): Promise<void>;
  artifactRange(chat: string, run: string, name: string, start: number, end: number): Promise<Uint8Array>;
}
