import { useEffect, useRef, useState } from 'react';
import { FolderOpen, X } from 'lucide-react';
import { listDatasetFiles } from './api';
import { remove } from './storage';
import type { Dataset, DatasetFile } from './types';
import { isWordFile } from './word-document';
import {findFiles,readFileContent} from './file-reading';
import type {ReadQuery,ReadResult} from './file-reading-types';

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length);
  return `${(bytes / 1024 ** power).toLocaleString('zh-CN', {maximumFractionDigits: 1})} ${units[power - 1]}`;
}

const pageSize = 25;

function FilePreview({ datasetId, file, back }: { datasetId: string; file: DatasetFile; back: () => void }) {
  const [offsets, setOffsets] = useState([0]);
  const [page, setPage] = useState<ReadResult>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [query,setQuery]=useState<ReadQuery>({});
  const [word,setWord]=useState(''),[region,setRegion]=useState(''),[sheet,setSheet]=useState('');
  const [member,setMember]=useState('');
  const tabular=/\.(csv|tsv|xlsx?|xlsm|xlsb|ods)$/i.test(member||file.path);
  const archivedFiles=Array.isArray(page?.members) ? page.members as {path:string;bytes:number|null}[] : undefined;
  function openMember(name:string){
    setWord('');setSheet('');setRegion('');setMember(name);setOffsets([0]);setQuery(name?{member:name}:{});
  }
  const label=isWordFile(file.path)?'Word 正文和表格':'文件内容';
  const offset = offsets[offsets.length - 1];
  useEffect(() => {
    const controller = new AbortController();
    setPage(undefined);
    setError('');
    readFileContent({datasetId,fileIndex:file.index},{...query,offset}, controller.signal).then(result => {
      if (!controller.signal.aborted) setPage(result);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '文档读取失败。');
    });
    return () => controller.abort();
  }, [datasetId, file.index, offset, attempt,query]);
  const next = page?.nextOffset;
  return <>
    <div className="word-preview-heading">
      <button type="button" className="text-link" onClick={back}>返回文件清单</button>
      <h3>{file.path}</h3>
    </div>
    <form className="reader-query" onSubmit={e=>{e.preventDefault();setOffsets([0]);setQuery({action:word?'search':'read',member:member||undefined,query:word||undefined,region:region||undefined,sheet:sheet||undefined});}}>
      <input aria-label="查找文件内容" placeholder="查找文字或记录" value={word} onChange={e=>setWord(e.target.value)}/>
      {tabular && <><input aria-label="工作表" placeholder="工作表名或序号" value={sheet} onChange={e=>setSheet(e.target.value)}/>
      <input aria-label="行列范围" placeholder="行号或单元格，如 B17" value={region} onChange={e=>setRegion(e.target.value)}/></>}
      <button type="submit">查询</button>
    </form>
    {member && <button type="button" className="text-link" onClick={()=>openMember('')}>返回压缩包目录</button>}
    {page && <small>{page.location}</small>}
    {error ? <p role="alert">{error} <button type="button" className="text-link" onClick={() => setAttempt(value => value + 1)}>重试</button></p>
      : !page ? <p role="status">正在读取文件…</p>
      : archivedFiles?.length ? <ul>{archivedFiles.map((item,index)=><li key={index}><button type="button" className="text-link" onClick={()=>openMember(item.path)}>{item.path}</button>
        {typeof item.bytes==='number' && <small>{formatBytes(item.bytes)}</small>}</li>)}</ul>
      : page.text ? <pre className="word-preview-text" tabIndex={0} aria-label={label} key={offset}>{page.text}</pre>
      : <p role="status">{String(page.note || '此范围没有可显示的文字。')}</p>}
    {(offsets.length > 1 || next != null) && <footer aria-label="文档分段">
      <button type="button" disabled={offsets.length === 1} onClick={() => setOffsets(items => items.slice(0, -1))}>上一段</button>
      <span>第 {offsets.length} 段</span>
      <button type="button" disabled={next == null} onClick={() => { if (next != null) setOffsets(items => [...items, next]); }}>下一段</button>
    </footer>}
  </>;
}

export default function DatasetFiles({ dataset, onClose, onRemoved }: { dataset: Dataset; onClose: () => void; onRemoved: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{files: DatasetFile[]; total?: number; nextOffset?: number|null}>();
  const [filter,setFilter]=useState('');
  const [previous,setPrevious]=useState<number[]>([]);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const [previewFile, setPreviewFile] = useState<DatasetFile>();
  async function removeCopy() {
    setRemoving(true);
    setRemoveError('');
    try {
      await remove('datasets', dataset.id);
      onRemoved();
    } catch (reason) {
      setRemoveError(reason instanceof Error ? reason.message : '移除失败，请重试。');
      setRemoving(false);
    }
  }
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    let active = true;
    setPage(undefined);
    setError('');
    const controller=new AbortController();
    const reading=filter.trim()?findFiles(dataset.id,filter,offset,pageSize,controller.signal):listDatasetFiles(dataset.id,offset,pageSize);
    reading
      .then(result => { if (active) setPage(result); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : '读取文件清单失败。'); });
    return () => { active = false; controller.abort(); };
  }, [dataset.id, offset, attempt,filter]);

  return <dialog ref={dialog} className="chat-file-dialog dataset-manifest" aria-label="文件清单" onClose={onClose} onCancel={event => { if (removing) event.preventDefault(); }}>
    <header><FolderOpen size={18}/><h2>{dataset.name}</h2><button className="icon-button" autoFocus disabled={removing} aria-label="关闭清单" onClick={() => dialog.current?.close()}><X size={18}/></button></header>
    {previewFile ? <FilePreview key={previewFile.index} datasetId={dataset.id} file={previewFile} back={() => setPreviewFile(undefined)}/> : <>
      <p>{dataset.format ?? '表格'} · {dataset.fileCount ?? 1} 个文件{typeof dataset.bytes === 'number' && ` · ${formatBytes(dataset.bytes)}`}</p>
      {(dataset.fileCount??1)>1 && <input aria-label="按文件名或路径查找" placeholder="按文件名或路径查找" value={filter} onChange={e=>{setFilter(e.target.value);setOffset(0);setPrevious([]);}}/>}
      {dataset.warnings?.map((warning, index) => <p key={index} className="manifest-warning">{warning}</p>)}
      {error ? <p role="alert">{error} <button className="text-link" onClick={() => setAttempt(value => value + 1)}>重试</button></p>
        : page ? <ul>{page.files.map(item => <li key={item.index}>
          <span>{item.path}</span>
          <button type="button" className="text-link word-read-link" aria-label={`${isWordFile(item.path)?'阅读正文和表格':'读取文件'} · ${item.path}`} onClick={() => setPreviewFile(item)}>{isWordFile(item.path)?'阅读正文和表格':'读取文件'}</button>
          <small>{formatBytes(item.size)}</small>
        </li>)}</ul>
        : <p role="status">正在读取清单…</p>}
      {page?.total!==undefined && page.total > pageSize && <footer><button disabled={offset === 0} onClick={() => setOffset(offset - pageSize)}>上一页</button>
        <span>{offset + 1}–{offset + page.files.length} / {page.total}</span>
        <button disabled={offset + page.files.length >= page.total} onClick={() => setOffset(offset + pageSize)}>下一页</button></footer>}
      {page && filter && !page.files.length && <p>没有匹配的文件。</p>}
      {page && filter && (page.nextOffset!=null || previous.length>0) && <footer>
        <button disabled={!previous.length} onClick={()=>{setOffset(previous.at(-1)!);setPrevious(previous.slice(0,-1));}}>上一页</button>
        <button disabled={page.nextOffset==null} onClick={()=>{setPrevious([...previous,offset]);setOffset(page.nextOffset!);}}>下一页</button>
      </footer>}
      <div className="manifest-remove">
        {removeError && <span role="alert">{removeError}</span>}
        {confirming ? <>
          <span>从当前设备的 BioInfoBuddy 数据库移除「{dataset.name}」？磁盘上的原文件和对话记录会保留。</span>
          <button type="button" disabled={removing} onClick={() => setConfirming(false)}>取消</button>
          <button type="button" disabled={removing} onClick={removeCopy}>{removing ? '正在移除…' : '确认移除'}</button>
        </> : <button type="button" onClick={() => setConfirming(true)}>移除本地副本</button>}
      </div>
    </>}
  </dialog>;
}
