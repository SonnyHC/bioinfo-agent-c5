import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, FileCode2, LoaderCircle, RefreshCw, Square, XCircle } from 'lucide-react';
import type { DesktopRunner, ScriptRun } from './script-run-types';
import './script-runner.css';

export const scriptRunStatuses = { running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止' };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const previewLimit = 64 * 1024 * 1024;

function FigurePreview({ runner, id, name }: { runner: DesktopRunner; id: string; name: string }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let source = '';
    setUrl('');
    setError('');
    runner.readArtifact(id, name).then(bytes => {
      if (!active) return;
      const type = /\.png$/i.test(name) ? 'image/png' : 'image/jpeg';
      source = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
      setUrl(source);
    }).catch(reason => { if (active) setError(message(reason)); });
    return () => { active = false; if (source) URL.revokeObjectURL(source); };
  }, [runner, id, name]);
  if (error) return <p role="alert" className="script-error">图片预览失败：{error}。可保存原文件查看。</p>;
  return url ? <figure className="script-figure-wrap"><img className="script-figure" src={url} alt={name}
    onError={() => setError('图片文件读取失败')}/><figcaption>{name}</figcaption></figure> : <p role="status">正在读取图片…</p>;
}

interface ScriptRunCardProps {
  runner: DesktopRunner;
  runId: string;
  conversationId: string;
  onUpdated?: (run: ScriptRun) => void;
  onStopRequested?: () => void;
}

export default function ScriptRunCard({ runner, runId, conversationId, onUpdated, onStopRequested }: ScriptRunCardProps) {
  const [run, setRun] = useState<ScriptRun>();
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [pending, setPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const [figureName, setFigureName] = useState('');
  const updated = useRef(onUpdated);
  updated.current = onUpdated;

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    setRun(undefined);
    setError('');
    setActionError('');
    async function poll() {
      const record = await runner.get(runId);
      if (!active) return;
      if (record.conversationId !== conversationId) throw new Error('请从所属对话打开这次运行。');
      setRun(record);
      updated.current?.(record);
      if (record.status === 'running') timer = setTimeout(() => { void poll().catch(failed); }, 650);
    }
    function failed(reason: unknown) { if (active) setError(message(reason)); }
    void poll().catch(failed);
    return () => { active = false; clearTimeout(timer); };
  }, [runner, runId, conversationId, revision]);

  const figures = run?.artifacts.filter(artifact => /\.(png|jpe?g)$/i.test(artifact.name) && artifact.size <= previewLimit) ?? [];
  const figure = figures.find(artifact => artifact.name === figureName) ?? figures[0];
  const vectorOutputs = run?.artifacts.some(artifact => /\.(pdf|svg)$/i.test(artifact.name));
  const largeImages = run?.artifacts.some(artifact => /\.(png|jpe?g)$/i.test(artifact.name) && artifact.size > previewLimit);

  async function stop() {
    if (pending || run?.status !== 'running') return;
    setPending(true);
    setActionError('');
    try {
      onStopRequested?.();
      const record = await runner.stop(runId);
      setRun(record);
      updated.current?.(record);
    } catch (reason) { setActionError(message(reason)); }
    finally { setPending(false); }
  }

  return <section className="script-run-card" aria-label="脚本运行结果" aria-busy={!run && !error}>
    {error ? <div className="script-run-error" role="alert"><p className="script-error">{error}</p>
      <button type="button" className="button" onClick={() => setRevision(value => value + 1)}><RefreshCw size={14}/>重新读取</button></div>
      : !run ? <p role="status" className="script-run-state"><LoaderCircle className="spinning" size={16}/>正在读取运行状态…</p> : <>
        <header className="script-run-heading"><div><FileCode2 size={16}/><strong>{run.scriptName}</strong></div>
          {run.status === 'running' && <button type="button" className="button" disabled={pending} onClick={() => void stop()}><Square size={12}/>停止运行</button>}
        </header>
        <p role="status" className={'script-run-state script-run-' + run.status}>
          {run.status === 'running' ? <LoaderCircle className="spinning" size={16}/> : run.status === 'completed' ? <CheckCircle2 size={16}/> : <XCircle size={16}/>}
          <strong>{scriptRunStatuses[run.status]}</strong><span>{run.environmentId}</span>
          {typeof run.exitCode === 'number' && <span>退出码 {run.exitCode}</span>}
        </p>
        {run.status === 'running' && !run.stdout && !run.stderr && <p className="script-note">脚本正在本机执行，日志和结果会在这里更新。</p>}
        {run.error && <p className="script-error">{run.error}</p>}
        {actionError && <p role="alert" className="script-error">{actionError}</p>}
        <div className="script-output">
          {run.stdout && <details className="script-run-log" open={run.status === 'running'}><summary>运行日志</summary><pre tabIndex={0}>{run.stdout}</pre></details>}
          {run.stderr && <details className="script-run-log" open={run.status === 'running' || run.status === 'failed'}><summary>消息与错误</summary><pre tabIndex={0}>{run.stderr}</pre></details>}
          {figure && <div className="script-figure-panel">
            {figures.length > 1 && <label className="script-figure-select">图片预览 · {figures.length} 张<select value={figure.name} onChange={event => setFigureName(event.target.value)}>
              {figures.map(artifact => <option key={artifact.name} value={artifact.name}>{artifact.name}</option>)}
            </select></label>}
            <FigurePreview key={run.id + figure.name} runner={runner} id={run.id} name={figure.name}/>
          </div>}
          {!!run.artifacts.length && <div><h4>输出文件 · {run.artifacts.length}</h4>
            <div className="script-artifacts">{run.artifacts.map(artifact => <button key={artifact.name} type="button" className="button" onClick={() => {
              runner.saveArtifact(run.id, artifact.name).catch(reason => setActionError(message(reason)));
            }}><Download size={14}/>{artifact.name}</button>)}</div>
          </div>}
          {vectorOutputs && <p className="script-note">PDF 与 SVG 可通过上方输出文件保存并查看原图。</p>}
          {largeImages && <p className="script-note">超过 64 MB 的图片可通过输出文件保存并查看。</p>}
          {run.status === 'completed' && !run.artifacts.length && <p className="script-note">本次运行没有输出文件。绘图脚本需将图片保存到工作目录。</p>}
          {run.scriptContent !== undefined && <details><summary>查看此次运行的代码</summary><pre tabIndex={0}>{run.scriptContent}</pre></details>}
        </div>
      </>}
  </section>;
}
