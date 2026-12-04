import { useEffect, useRef, useState } from 'react';
import { Play, RefreshCw } from 'lucide-react';
import type { FileRow } from './chat-transcript';
import type { DesktopRunner, ScriptEnvironment, ScriptRun } from './script-run-types';
import { executeScript, SCRIPT_RUNS_CHANGED } from './script-execution';
import ScriptRunCard, { scriptRunStatuses } from './ScriptRunCard';
import './script-runner.css';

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

export default function ScriptRunner({ runner, conversationId, file, files = [], datasets = [], selectedDatasetId, initialRunId }: RunnerProps) {
  const [environments, setEnvironments] = useState<ScriptEnvironment[]>([]);
  const [environmentId, setEnvironmentId] = useState('');
  const [datasetId, setDatasetId] = useState(selectedDatasetId ?? '');
  const [runs, setRuns] = useState<ScriptRun[]>([]);
  const [selected, setSelected] = useState(initialRunId ?? '');
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [listError, setListError] = useState('');
  const [revision, setRevision] = useState(0);
  const [preparing, setPreparing] = useState('');
  const transfer = useRef<AbortController | null>(null);
  const filename = file?.name;
  useEffect(() => () => transfer.current?.abort(), [conversationId, filename]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let fetching = false;
    let newest: string | undefined;
    setLoading(true);
    setListError('');
    async function refresh() {
      if (fetching) return;
      fetching = true;
      try {
        const records = (await runner.list(conversationId)).filter(run => !filename || run.scriptName === filename);
        if (!active) return;
        setRuns(records);
        setListError('');
        const next = records[0]?.id;
        setSelected(id => newest !== undefined && next && next !== newest ? next : records.some(run => run.id === id) ? id : initialRunId ?? next ?? '');
        newest = next ?? '';
      } catch (reason) { if (active) setListError(message(reason)); }
      finally {
        fetching = false;
        if (active) { setLoading(false); clearTimeout(timer); timer = setTimeout(() => { void refresh(); }, 2000); }
      }
    }
    const changed = () => { clearTimeout(timer); void refresh(); };
    window.addEventListener(SCRIPT_RUNS_CHANGED, changed);
    void refresh();
    return () => { active = false; clearTimeout(timer); window.removeEventListener(SCRIPT_RUNS_CHANGED, changed); };
  }, [conversationId, filename, runner, revision, initialRunId]);

  useEffect(() => {
    let active = true;
    if (!filename) return;
    setError('');
    const language = /\.py$/i.test(filename) ? 'python' : 'r';
    runner.listEnvironments().then(records => {
      if (!active) return;
      const matching = records.filter(env => env.language === language);
      setEnvironments(matching);
      setEnvironmentId(id => matching.some(env => env.id === id) ? id : matching[0]?.id ?? '');
    }).catch(reason => { if (active) setError(message(reason)); });
    return () => { active = false; };
  }, [filename, runner, revision]);

  async function start() {
    if (!file || !environmentId || pending) return;
    setPending(true);
    setError('');
    const controller = new AbortController();
    transfer.current = controller;
    try {
      await executeScript({
        runner, conversationId, environmentId, datasetId: datasetId || undefined,
        script: { name: file.name, content: file.content },
        files: files.filter(other => other.name !== file.name && other.state === 'done')
          .map(other => ({ name: other.name, content: other.content })),
        signal: controller.signal, force: true,
        onProgress: text => { if (transfer.current === controller) setPreparing(text); },
        onStarted: run => {
          transfer.current = null;
          setPreparing('');
          setPending(false);
          setRuns(current => [run, ...current.filter(record => record.id !== run.id)]);
          setSelected(run.id);
        },
      });
    } catch (reason) { if (!controller.signal.aborted) setError(message(reason)); }
    finally {
      if (transfer.current === controller) transfer.current = null;
      setPreparing('');
      setPending(false);
    }
  }

  const running = runs.find(run => run.id === selected)?.status === 'running';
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
      <button className="button script-start" type="button" disabled={loading || pending || running || !environmentId} onClick={() => void start()}><Play size={14}/>{runs.length ? '再次运行' : '运行'}</button>
    </div>}
    {preparing && <div className="script-history"><span role="status">{preparing}</span>
      <button type="button" className="button" onClick={() => transfer.current?.abort()}>取消准备</button></div>}
    {file && datasetId && <p className="script-note">脚本可用原文件名和目录相对路径读取选中的数据。</p>}
    {(error || listError) && <p role="alert" className="script-error">{error || listError}</p>}
    {!!runs.length && <div className="script-history">
      <label>运行记录<select value={selected} disabled={pending} onChange={event => setSelected(event.target.value)}>
        {runs.map(run => <option key={run.id} value={run.id}>{new Date(run.startedAt).toLocaleString()} · {run.scriptName} · {scriptRunStatuses[run.status]}</option>)}
      </select></label>
    </div>}
    {!file && !loading && !runs.length && !listError && <p>当前对话还没有运行过脚本。</p>}
    {selected && <ScriptRunCard key={selected} runner={runner} runId={selected} conversationId={conversationId}
      onUpdated={run => setRuns(current => current.map(record => record.id === run.id ? run : record))}/>}
  </section>;
}
