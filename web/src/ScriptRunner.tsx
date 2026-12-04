import { useEffect, useRef, useState } from 'react';
import { Download, Play, RefreshCw, Square } from 'lucide-react';
import type { FileRow } from './chat-transcript';
import type { DesktopRunner, ScriptEnvironment, ScriptRun } from './script-run-types';
import { iterateDatasetFiles, readDatasetFileChunks } from './api';
import {prepareLibraryFile} from './file-reading';
import './script-runner.css';

const statuses = { running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止' };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

interface RunnerProps {
  runner: DesktopRunner;
  conversationId: string;
  file?: FileRow;
  files?: FileRow[];
  datasets?: { id: string; name: string }[];
  selectedDatasetId?: string;
  initialRunId?: string;
}

function FigurePreview({ runner, id, name }: { runner: DesktopRunner; id: string; name: string }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let source = '';
    runner.readArtifact(id, name).then(bytes => {
      if (!active) return;
      const type = /\.png$/i.test(name) ? 'image/png' : 'image/jpeg';
      source = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
      setUrl(source);
    }).catch(reason => { if (active) setError(message(reason)); });
    return () => { active = false; if (source) URL.revokeObjectURL(source); };
  }, [runner, id, name]);
  if (error) return <p role="alert">{error}</p>;
  return url ? <img className="script-figure" src={url} alt={name}/> : <p role="status">正在读取图片…</p>;
}

export default function ScriptRunner({ runner, conversationId, file, files = [], datasets = [], selectedDatasetId, initialRunId }: RunnerProps) {
  const [environments, setEnvironments] = useState<ScriptEnvironment[]>([]);
  const [environmentId, setEnvironmentId] = useState('');
  const [datasetId, setDatasetId] = useState(selectedDatasetId ?? '');
  const [runs, setRuns] = useState<ScriptRun[]>([]);
  const [selected, setSelected] = useState(initialRunId ?? '');
  const [detail, setDetail] = useState<ScriptRun>();
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [preparing, setPreparing] = useState('');
  const transfer = useRef<AbortController | null>(null);
  const filename = file?.name;
  useEffect(() => () => transfer.current?.abort(), [conversationId, filename]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    async function load() {
      const records = (await runner.list(conversationId)).filter(run => !filename || run.scriptName === filename);
      if (!active) return;
      setRuns(records);
      setSelected(id => records.some(run => run.id === id) ? id : records[0]?.id ?? '');
      if (filename) {
        const language = /\.py$/i.test(filename) ? 'python' : 'r';
        const matching = (await runner.listEnvironments()).filter(env => env.language === language);
        if (!active) return;
        setEnvironments(matching);
        setEnvironmentId(id => matching.some(env => env.id === id) ? id : matching[0]?.id ?? '');
      }
    }
    load().catch(reason => { if (active) setError(message(reason)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [conversationId, filename, runner, revision]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    setDetail(undefined);
    if (!selected) return;
    async function poll() {
      const run = await runner.get(selected);
      if (!active) return;
      setDetail(run);
      if (run.status === 'running') {
        timer = setTimeout(() => { void poll().catch(failed); }, 650);
      } else {
        setRuns(current => current.map(record => record.id === run.id ? { ...record, status: run.status } : record));
      }
    }
    function failed(reason: unknown) { if (active) setError(message(reason)); }
    void poll().catch(failed);
    return () => { active = false; clearTimeout(timer); };
  }, [runner, selected, revision]);

  async function start() {
    if (!file || !environmentId || pending) return;
    setPending(true);
    setError('');
    const controller = new AbortController();
    transfer.current = controller;
    let inputSession: string | undefined;
    try {
      if (datasetId) {
        setPreparing('正在准备运行数据…');
        inputSession = await runner.beginInputs(conversationId);
        for await (const data of iterateDatasetFiles(datasetId)) {
          controller.signal.throwIfAborted();
          setPreparing('正在准备 ' + data.path);
          const reader=window.bioInfoBuddyDesktop?.reader;
          if(reader){
            await prepareLibraryFile(datasetId,data,controller.signal);
            await reader.copyInput(inputSession,conversationId,datasetId,data);
            continue;
          }
          let offset = 0;
          if (!data.size) {
            await runner.appendInput(inputSession, conversationId, {path:data.path, size:0, offset:0, bytes:new Uint8Array()});
          } else {
            for await (const bytes of readDatasetFileChunks(datasetId, data)) {
              controller.signal.throwIfAborted();
              await runner.appendInput(inputSession, conversationId, {path:data.path, size:data.size, offset, bytes});
              offset += bytes.length;
            }
            if (offset !== data.size) throw new Error('输入文件读取不完整：' + data.path);
          }
        }
        controller.signal.throwIfAborted();
        setPreparing('');
      }
      const run = await runner.start({
        conversationId, environmentId, script: { name: file.name, content: file.content },
        files: files.filter(other => other.name !== file.name && other.state === 'done')
          .map(other => ({ name: other.name, content: other.content })), inputSession,
      });
      inputSession = undefined;
      setRuns(current => [run, ...current.filter(record => record.id !== run.id)]);
      setSelected(run.id);
    } catch (reason) { if (!controller.signal.aborted) setError(message(reason)); }
    finally {
      if (inputSession) await runner.discardInputs(inputSession, conversationId).catch(reason => setError(message(reason)));
      transfer.current = null;
      setPreparing('');
      setPending(false);
    }
  }

  async function stop() {
    if (!selected || pending) return;
    setPending(true);
    setError('');
    try { await runner.stop(selected); setRevision(rev => rev + 1); }
    catch (reason) { setError(message(reason)); }
    finally { setPending(false); }
  }

  const running = (detail ?? runs.find(run => run.id === selected))?.status === 'running';
  const figure = detail?.artifacts.find(artifact => /\.(png|jpe?g)$/i.test(artifact.name) && artifact.size <= 4 * 1024 * 1024);
  return <section className="script-runner" aria-label={file ? '在本机运行脚本' : '本对话脚本运行记录'}>
    <header><h3>{file ? '在本机运行' : '本对话的脚本运行记录'}</h3>
      <button type="button" className="icon-button" title="刷新环境和记录" aria-label="刷新环境和记录"
        disabled={loading || pending} onClick={() => setRevision(rev => rev + 1)}><RefreshCw size={14}/></button></header>
    {file && <div className="script-controls">
      <label>运行环境<select value={environmentId} disabled={loading || pending} onChange={event => setEnvironmentId(event.target.value)}>
        {!environments.length && <option value="">{loading ? '正在查找…' : '未找到，请先在“环境配置”安装'}</option>}
        {environments.map(env => <option key={env.id} value={env.id}>{env.label}</option>)}
      </select></label>
      <label>输入数据<select value={datasetId} disabled={pending} onChange={event => setDatasetId(event.target.value)}>
        <option value="">不附加数据</option>{datasets.map(data => <option key={data.id} value={data.id}>{data.name}</option>)}
      </select></label>
      <button className="button script-start" type="button" disabled={loading || pending || running || !environmentId} onClick={() => void start()}><Play size={14}/>运行</button>
    </div>}
    {preparing && <div className="script-history"><span role="status">{preparing}</span>
      <button type="button" className="button" onClick={() => transfer.current?.abort()}>取消准备</button></div>}
    {file && datasetId && <p className="script-note">脚本可用原文件名和目录相对路径读取选中的数据。</p>}
    {error && <p role="alert" className="script-error">{error}</p>}
    {!!runs.length && <div className="script-history">
      <label>运行记录<select value={selected} disabled={pending} onChange={event => setSelected(event.target.value)}>
        {runs.map(run => <option key={run.id} value={run.id}>{new Date(run.startedAt).toLocaleString()} · {run.scriptName} · {statuses[run.status]}</option>)}
      </select></label>
      {running && <button type="button" className="button" disabled={pending} onClick={() => void stop()}><Square size={12}/>停止运行</button>}
    </div>}
    {!file && !loading && !runs.length && !error && <p>当前对话还没有运行过脚本。</p>}
    {detail && <div className="script-output">
      <p role="status"><strong>{statuses[detail.status]}</strong> · {environments.find(env => env.id === detail.environmentId)?.label ?? detail.environmentId}
        {typeof detail.exitCode === 'number' && ' · 退出码 ' + detail.exitCode}</p>
      {detail.error && <p className="script-error">{detail.error}</p>}
      {detail.stdout && <div><h4>标准输出</h4><pre tabIndex={0}>{detail.stdout}</pre></div>}
      {detail.stderr && <div><h4>标准错误</h4><pre tabIndex={0}>{detail.stderr}</pre></div>}
      {!!detail.artifacts.length && <div><h4>输出文件</h4>
        <div className="script-artifacts">{detail.artifacts.map(artifact =>
          <button key={artifact.name} type="button" className="button" onClick={() => {
            runner.saveArtifact(detail.id, artifact.name).catch(reason => setError(message(reason)));
          }}><Download size={14}/>{artifact.name}</button>)}</div></div>}
      {figure && <FigurePreview key={detail.id + figure.name} runner={runner} id={detail.id} name={figure.name}/>}
      {detail.scriptContent !== undefined && <details><summary>查看此次运行的代码</summary><pre tabIndex={0}>{detail.scriptContent}</pre></details>}
    </div>}
  </section>;
}
