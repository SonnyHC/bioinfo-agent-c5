import { workbookQuery } from './common-workbook';
import type { ReadQuery } from '../file-reading-types';

self.onmessage = async (event: MessageEvent<{id:number;key:string;bytes?:Uint8Array;path:string;q:ReadQuery}>) => {
  const {id, key, bytes, path, q} = event.data;
  try { self.postMessage({id, result:await workbookQuery(key, bytes, path, q)}); }
  catch (error) { self.postMessage({id, error:error instanceof Error ? error.message : '工作簿读取失败。'}); }
};
