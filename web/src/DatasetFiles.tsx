import { useEffect, useRef, useState } from 'react';
import { FolderOpen, X } from 'lucide-react';
import { listDatasetFiles } from './api';
import { remove } from './storage';
import type { Dataset, DatasetFile } from './types';

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length);
  return `${(bytes / 1024 ** power).toLocaleString('zh-CN', {maximumFractionDigits: 1})} ${units[power - 1]}`;
}

const pageSize = 25;

export default function DatasetFiles({ dataset, onClose, onRemoved }: { dataset: Dataset; onClose: () => void; onRemoved: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{files: DatasetFile[]; total: number}>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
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
    listDatasetFiles(dataset.id, offset, pageSize)
      .then(result => { if (active) setPage(result); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : '读取文件清单失败。'); });
    return () => { active = false; };
  }, [dataset.id, offset, attempt]);

  return <dialog ref={dialog} className="chat-file-dialog dataset-manifest" aria-label="文件清单" onClose={onClose} onCancel={event => { if (removing) event.preventDefault(); }}>
    <header><FolderOpen size={18}/><h2>{dataset.name}</h2><button className="icon-button" autoFocus disabled={removing} aria-label="关闭清单" onClick={() => dialog.current?.close()}><X size={18}/></button></header>
    <p>{dataset.format ?? '表格'} · {dataset.fileCount ?? 1} 个文件{typeof dataset.bytes === 'number' && ` · ${formatBytes(dataset.bytes)}`}</p>
    {dataset.warnings?.map((warning, index) => <p key={index} className="manifest-warning">{warning}</p>)}
    {error ? <p role="alert">{error} <button className="text-link" onClick={() => setAttempt(value => value + 1)}>重试</button></p>
      : page ? <ul>{page.files.map(item => <li key={item.index}><span>{item.path}</span><small>{formatBytes(item.size)}</small></li>)}</ul>
      : <p role="status">正在读取清单…</p>}
    {page && page.total > pageSize && <footer><button disabled={offset === 0} onClick={() => setOffset(offset - pageSize)}>上一页</button>
      <span>{offset + 1}–{offset + page.files.length} / {page.total}</span>
      <button disabled={offset + page.files.length >= page.total} onClick={() => setOffset(offset + pageSize)}>下一页</button></footer>}
    <div className="manifest-remove">
      {removeError && <span role="alert">{removeError}</span>}
      {confirming ? <>
        <span>从当前设备的 BioInfoBuddy 数据库移除「{dataset.name}」？磁盘上的原文件和对话记录会保留。</span>
        <button type="button" disabled={removing} onClick={() => setConfirming(false)}>取消</button>
        <button type="button" disabled={removing} onClick={removeCopy}>{removing ? '正在移除…' : '确认移除'}</button>
      </> : <button type="button" onClick={() => setConfirming(true)}>移除本地副本</button>}
    </div>
  </dialog>;
}
