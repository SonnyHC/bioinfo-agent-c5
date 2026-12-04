import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, ArrowUpRight, BookOpen, Check, Database, Dna, Download, FolderOpen, History, LoaderCircle, Menu, MessageSquare, Package, Plus, Settings2, Square, Terminal, Upload, X } from 'lucide-react';
import { api, importDatasets } from './api';
import type { Dataset, ImportProgress } from './types';
import DatasetFiles, { formatBytes } from './DatasetFiles';
import { providers, PROVIDER, savedSettings, storeSettings, type Provider, type ModelSettings } from './model-settings';
import { requestModel } from './model-api';
import { list, save } from './storage';
import { runAgent } from './agent-loop';
import type { Message, ToolEvent } from './agent-loop';
import { executeTool, systemPrompt, toolDefinitions, toolLabels } from './agent-tools';
import { skillCatalog, type AnalysisSkill } from './skill-catalog';
import { skillPrompt } from './skill-library';

import RunHistory from './RunHistory';
import ChatFiles from './ChatFiles';
import { chatTranscript, recoverToolCalls } from './chat-transcript';
import V1ExamplePicker from './V1ExamplePicker';
import Tutorial from './Tutorial';
import { appRoute, messageParts, safeAppLink, viewLabels } from './navigation';
import type { MainView } from './navigation';
import './chat.css';
const ReferenceGenomes = lazy(() => import('./ReferenceGenomes'));
const SkillStore = lazy(() => import('./SkillStore'));
const OmicsResources = lazy(() => import('./OmicsResources'));
const Environments = lazy(() => import('./Environments'));

const primaryNavigation = [
  { id: 'chat', icon: MessageSquare },
  { id: 'skills', icon: Package },
  { id: 'omics', icon: Database },
  { id: 'tutorial', icon: BookOpen },
  { id: 'environments', icon: Terminal },
  { id: 'genomes', icon: Dna },
  { id: 'history', icon: History },
] as const;

interface ReplyNotice { state: 'stopped' | 'error'; text: string }
interface Conversation {
  id: string; title: string; createdAt: string; messages: Message[]; events: ToolEvent[]; skillId?: string; datasetId?: string;
  awaitingReply?: boolean;
  // User turn numbers stay stable when interrupted tool calls are recovered.
  replyNotices?: Record<number, ReplyNotice>;
}
const fresh = (): Conversation => ({ id: crypto.randomUUID(), title: '新对话', createdAt: new Date().toISOString(), messages: [], events: [] });
function datasetPrompt(dataset: Dataset) {
  const task = dataset.kind === 'raw'
    ? '请查看文件清单，说明数据结构以及适合的分析方法。'
    : '请检查表格的字段、数据质量和适合的分析方法。';
  return `数据「${dataset.name}」（数据 ID：${dataset.id}）。${task}`;
}
function finishWithNotice(chat: Conversation, notice: ReplyNotice): Conversation {
  const turn = chat.messages.filter(message => message.role === 'user').length;
  return { ...chat, awaitingReply: false, replyNotices: { ...chat.replyNotices, [turn]: notice } };
}
function recover(previous: Conversation): Conversation {
  const messages = recoverToolCalls(previous.messages);
  const selected = previous.skillId === 'cell-annotation-evidence' ? 'cell-annotation-review' : previous.skillId;
  const skillId = skillCatalog.some(skill => skill.id === selected) ? selected : undefined;
  const recovered: Conversation = { ...previous, skillId, messages, events: previous.events.map(event => event.state === 'running' ? { ...event, state: 'error', detail: '上次操作已中断' } : event) };
  return previous.awaitingReply ? finishWithNotice(recovered, { state: 'stopped', text: '上次回复已中断，可以继续对话。' }) : recovered;
}

const examplePrompts = [
  '单细胞质控时，nFeature_RNA 和线粒体比例的阈值应该怎么定？',
  '我有一份 RNA-seq count 矩阵，差异分析选 DESeq2 还是 edgeR？',
  '两组样本量都只有 3 个，箱线图上还适合做 t 检验吗？',
];

function MessageText({ parts, onOpen }: { parts: ReturnType<typeof messageParts>; onOpen: (href:string)=>void }) {
  return <div className="chat-message-text">{parts.map((part,index) => part.href ? <a key={index} href={part.href} onClick={event=>{if(!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&!event.altKey){event.preventDefault();onOpen(part.href!);}}}>{part.text} ↗</a> : <span key={index}>{part.text}</span>)}</div>;
}

export default function Chat() {
  const desktop = Boolean(window.bioInfoBuddyDesktop);
  const storageLocation = desktop ? '本机' : '此浏览器';
  const initialRoute = appRoute(window.location.pathname + window.location.search);
  const [view, setView] = useState<MainView>(initialRoute.view);
  const mobileNavigation = useRef<HTMLDialogElement>(null);
  const [conversation, setConversation] = useState<Conversation>(fresh);
  const transcript = useMemo(() => chatTranscript(conversation.messages, conversation.events), [conversation.messages, conversation.events]);
  const [history, setHistory] = useState<Conversation[]>([]);
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [input, setInput] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(providers.deepseek.model);
  const [provider, setProvider] = useState<Provider>('deepseek');
  const [workspace, setWorkspace] = useState('');
  const activeSettings = useRef<ModelSettings>({provider:'deepseek',key:'',model:providers.deepseek.model,workspace:'',remember:false});
  const [routeKey,setRouteKey] = useState(window.location.search);
  function restoreSettings(value:ModelSettings) {setProvider(value.provider);setApiKey(value.key);setModel(value.model);setWorkspace(value.workspace);setRemember(value.remember);}
  function openSettings() {restoreSettings(activeSettings.current);setError('');setSettings(true);}
  function closeSettings() {restoreSettings(activeSettings.current);setSettings(false);setError('');}
  const [selectedDataset, setSelectedDataset] = useState<Dataset|null>(null);
  const requestedDataset = useRef(new URLSearchParams(window.location.search).get('dataset'));
  const preparedRequest = useRef(false);
  const suggestedInput = useRef('');
  const [remember, setRemember] = useState(false);
  const [settings, setSettings] = useState(false);
  const [examplePicker,setExamplePicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [manifest, setManifest] = useState<Dataset | null>(null);
  const importAbort = useRef<AbortController | null>(null);
  const directory = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const messageScroll = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const started = useRef(false);

  function showRoute(path: string, push = true) {
    const safe = safeAppLink(path);
    if (!safe) return;
    const next = appRoute(safe);
    if (push) window.history.pushState(null, '', safe);
    setView(next.view); setRouteKey(safe);
    mobileNavigation.current?.close();
    if (next.view === 'chat' && next.request.dataset) void selectForChat(next.request.dataset, false);
    void refreshData();
  }
  function navigate(next:MainView) { showRoute(`/?view=${next}`); }
  function suggestDataset(dataset: Dataset) {
    const suggestion = datasetPrompt(dataset);
    const previous = suggestedInput.current;
    setInput(value => value.trim() && value !== previous ? value : suggestion);
    suggestedInput.current = suggestion;
  }
  async function selectForChat(id: string, push = true) {
    try {
      const selected = await api<Dataset>(`/datasets/${encodeURIComponent(id)}`);
      setSelectedDataset(selected); setError('');
      suggestDataset(selected);
      requestedDataset.current = id; preparedRequest.current = true;
      setView('chat'); mobileNavigation.current?.close();
      if (push) window.history.pushState({chatId: conversation.id}, '', `/?view=chat&dataset=${encodeURIComponent(id)}`);
      await refreshData();
    } catch (reason) {setError(reason instanceof Error ? reason.message : '无法打开此数据。');setView('chat');}
  }
  function openConversation(chat: Conversation) {
    setConversation(chat);
    const selected = datasets.find(value => value.id === chat.datasetId);
    setSelectedDataset(selected ?? null);
    requestedDataset.current = selected?.id ?? null;
    preparedRequest.current = true;
    suggestedInput.current = '';
    setInput('');
    setError('');
    navigate('chat');
  }
  function newChat() { openConversation(fresh()); }
  function useSkill(skill: AnalysisSkill) {
    if (started.current || loading) return;
    openConversation({...fresh(), skillId:skill.id});
    setInput(skill.starter);
  }
  async function refreshData() {
    const data = await api<{datasets:Dataset[]}>('/datasets');
    setDatasets(data.datasets);
    if (requestedDataset.current && !preparedRequest.current) {
      const selected = data.datasets.find(item=>item.id===requestedDataset.current);
      preparedRequest.current = true;
      if (selected) {setSelectedDataset(selected);suggestDataset(selected);}
      else setError(`${storageLocation}中找不到指定数据，请重新导入。`);
    }
    return data.datasets;
  }
  useEffect(() => {
    document.title = desktop ? 'BioInfoBuddy' : 'bioinfobuddy';
    try {
      const selected = localStorage.getItem(PROVIDER) || 'deepseek';
      const current = (Object.hasOwn(providers,selected) ? selected : 'deepseek') as Provider;
      const saved = savedSettings(current);
      restoreSettings(saved); activeSettings.current = saved; setSettings(false);
    } catch { setSettings(false); }
    void Promise.all([list<Conversation>('chats'), refreshData()]).then(([saved, imported]) => {
      // Recover every saved conversation, including older history selections.
      const recovered = saved.map(recover);
      setHistory(recovered);
      const restored = recovered.find(item => item.id === window.history.state?.chatId)
        ?? (!requestedDataset.current ? recovered[0] : undefined);
      if (restored) {
        setConversation(restored);
        if (!requestedDataset.current && restored.datasetId) {
          setSelectedDataset(imported.find(item => item.id === restored.datasetId) ?? null);
        }
      }
    }).catch(reason => setError(String(reason.message))).finally(() => setLoading(false));
    const onFocus = () => { void refreshData().catch(() => {}); };
    window.addEventListener('focus', onFocus);

    return () => { window.removeEventListener('focus', onFocus); importAbort.current?.abort(); };
  }, []);
  useEffect(() => {
    if (!loading) window.history.replaceState({ ...window.history.state, chatId: conversation.id }, '');
  }, [loading, conversation.id, routeKey]);
  useEffect(() => {
    const onPop = () => showRoute(window.location.pathname + window.location.search, false);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    if (settings && !dialog.current?.open) dialog.current?.showModal();
    if (!settings && dialog.current?.open) dialog.current.close();
  }, [settings]);
  useLayoutEffect(() => { followLatest.current = true; }, [conversation.id, view]);
  useLayoutEffect(() => {
    const scroll = messageScroll.current;
    if (view === 'chat' && scroll && followLatest.current) scroll.scrollTop = scroll.scrollHeight;
  }, [conversation, view]);

  async function persist(next: Conversation) {
    setConversation(previous => previous.id === next.id ? next : previous);
    setHistory(previous => [next, ...previous.filter(item => item.id !== next.id)]);
    await save('chats', next);
  }
  function saveSettings() {
    try {
      const value = {provider,key:apiKey.trim(),model:model.trim(),workspace:workspace.trim(),remember};
      storeSettings(value); activeSettings.current = value; restoreSettings(value); setSettings(false); setError('');
    } catch (reason) {setError(reason instanceof Error ? reason.message : '无法保存设置。');}
  }
  async function send(resume = false) {
    const prompt = input.trim();
    if ((!resume && !prompt) || started.current || loading) return;
    if (!apiKey) { openSettings(); return; }
    started.current = true; setBusy(true); setError('');
    if (!resume) setInput('');
    followLatest.current = true;
    abort.current = new AbortController();
    const signal = abort.current.signal;
    const notices = {...conversation.replyNotices};
    if (resume) delete notices[conversation.messages.filter(message => message.role === 'user').length];
    let current: Conversation = {
      ...conversation, awaitingReply:true, replyNotices:notices,
      datasetId: resume ? conversation.datasetId : selectedDataset?.id,
      messages:resume ? conversation.messages : [...conversation.messages, {role:'user', content:prompt}],
      title:conversation.messages.length ? conversation.title : prompt.slice(0, 28),
    };
    const stopped: ReplyNotice = { state: 'stopped', text: '已停止，可以继续对话。' };
    const onStop = () => {
      current = finishWithNotice(current, stopped);
      // Reflect Stop even if the pending tool or local save takes time to finish.
      // The catch below saves the settled tool results and reports storage errors.
      void persist(current).catch(() => {});
    };
    signal.addEventListener('abort', onStop, { once: true });
    try {
      await persist(current);
      await runAgent({
        messages: current.messages, fileContents: transcript.fileContents, signal,
        request: async (messages, instruction) => {
          const workflows = await skillPrompt(current.skillId);
          const names = Object.keys(transcript.fileContents);
          const fileContext = names.length ? `\n本轮开始前已保存在对话里的脚本文件名：${JSON.stringify(names)}` : '';
          const datasetContext = current.datasetId ? `\n用户选择了数据集 ID ${current.datasetId}，可按需检查该数据集。` : '';
          return requestModel(activeSettings.current, [{role:'system',content:`${systemPrompt}\n${workflows}${fileContext}${datasetContext}`},...messages], toolDefinitions, signal, instruction);
        },
        execute: (name, args) => executeTool(name, args, signal, conversation.id),
        changed: async (messages, event, awaiting) => {
          const events = event ? [...current.events.filter(item => item.id !== event.id), { ...event }] : current.events;
          current = { ...current, messages, events, awaitingReply: Boolean(awaiting) && !signal.aborted };
          await persist(current);
        },
      });
      await refreshData().catch(reason => setError(reason instanceof Error ? reason.message : '刷新数据列表失败。'));
    } catch (reason) {
      const text = reason instanceof Error ? reason.message : '本次请求未完成。';
      if (current.awaitingReply || signal.aborted) {
        current = recover(finishWithNotice(current, signal.aborted ? stopped : { state: 'error', text }));
        await persist(current).catch(saveError => {
          if (saveError instanceof Error && saveError.message !== text) setError(saveError.message);
        });
      } else setError(text);
    }
    finally { signal.removeEventListener('abort', onStop); started.current = false; setBusy(false); abort.current = null; }
  }
  async function upload(selected: File[]) {
    if (started.current || !selected.length) return;
    const controller = new AbortController();
    importAbort.current = controller;
    started.current = true;
    setBusy(true);
    setError('');
    setProgress({ loadedBytes: 0, totalBytes: selected.reduce((sum, file) => sum + file.size, 0), completedFiles: 0, totalFiles: selected.length });
    try {
      const imported = await importDatasets(selected, { signal: controller.signal, onProgress: setProgress });
      await selectForChat(imported.id);
    } catch (reason) {
      setError(controller.signal.aborted ? '已取消导入。' : reason instanceof Error ? reason.message : '导入失败。');
    } finally {
      started.current = false;
      importAbort.current = null;
      setBusy(false);
      setProgress(null);
    }
  }
  function chooseFiles(event: React.ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    void upload(selected);
  }
  function clearRemovedDataset() {
    const id = manifest?.id;
    setManifest(null);
    if (!id) return;
    setDatasets(items => items.filter(item => item.id !== id));
    if (selectedDataset?.id === id) {
      setSelectedDataset(null);
      requestedDataset.current = null;
      preparedRequest.current = true;
      if (input === suggestedInput.current) setInput('');
      suggestedInput.current = '';
      const url = new URL(window.location.href);
      if (url.searchParams.get('dataset') === id) {
        url.searchParams.delete('dataset');
        window.history.replaceState(window.history.state, '', url);
      }
    }
    if (conversation.datasetId === id) {
      const updated = {...conversation, datasetId: undefined};
      if (conversation.messages.length) void persist(updated).catch(reason => setError(String(reason)));
      else setConversation(updated);
    }
    void refreshData().catch(reason => setError(String(reason)));
  }
  function exportChat() {
    const blob = new Blob([JSON.stringify(conversation, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob); const link = document.createElement('a');
    link.href = url; link.download = `bioinfobuddy-chat-${conversation.id.slice(0, 8)}.json`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const latestEvent = conversation.events.at(-1);
  const runningTool = conversation.awaitingReply && latestEvent?.state === 'running' ? latestEvent : undefined;
  let turn = 0;
  const navigation = <>
    <a href="/" className="chat-brand" aria-label={desktop ? '返回 AI 对话' : '返回 BioInfoBuddy 启动页'} onClick={event => {
      if (desktop) { event.preventDefault(); navigate('chat'); }
    }}><Dna size={24}/><strong>BioinfoBuddy</strong></a>
    <button className="button new-chat" disabled={busy || loading} onClick={newChat}><Plus size={17}/>新对话</button>
    <nav className="chat-primary-nav" aria-label="主要功能">
      {primaryNavigation.map(({ id, icon: Icon }) => (
        <button key={id} className={view === id ? 'active' : ''} aria-current={view === id ? 'page' : undefined} onClick={() => navigate(id)}>
          <Icon size={17}/><span>{viewLabels[id]}</span>
        </button>
      ))}
    </nav>
    <span className="chat-section-label">最近对话</span>
    <nav className="chat-history" aria-label="最近对话">{history.map(item=><button key={item.id} disabled={busy} className={view==='chat'&&item.id===conversation.id?'active':''} onClick={()=>openConversation(item)} title={item.title}><MessageSquare size={15}/><span>{item.title}</span></button>)}{!history.length&&<p>暂无对话。对话记录保存在{storageLocation}。</p>}</nav>
    <div className="chat-rail-bottom"><button disabled={busy} onClick={()=>{mobileNavigation.current?.close();openSettings();}}><Settings2 size={16}/>{apiKey?'模型设置':'配置模型 API'}</button></div>
  </>;
  return <div className="chat-shell">
    <aside className="chat-rail" aria-label="主侧边栏">{navigation}</aside>
    <dialog ref={mobileNavigation} className="chat-navigation-dialog" aria-label="导航菜单"><button className="icon-button chat-menu-close" aria-label="关闭导航菜单" onClick={()=>mobileNavigation.current?.close()}><X size={20}/></button>{navigation}</dialog>
    <main className="chat-main">
      <header className="chat-header"><button className="icon-button chat-menu" aria-label="打开导航菜单" onClick={()=>mobileNavigation.current?.showModal()}><Menu size={20}/></button><span>{view==='chat'&&conversation.messages.length?conversation.title:viewLabels[view]}</span><div><button className="chat-model" disabled={busy} onClick={openSettings}>{model}<Settings2 size={13}/></button>{view==='chat'&&<button className="icon-button" aria-label="导出当前对话" disabled={!conversation.messages.length} onClick={exportChat}><Download size={16}/></button>}</div></header>
      <section className="chat-conversation" hidden={view!=='chat'} aria-label="AI 对话">
      <div ref={messageScroll} className={`chat-scroll${conversation.messages.length ? '' : ' chat-scroll-empty'}`} onScroll={event => {
        const scroll = event.currentTarget;
        followLatest.current = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 48;
      }}>
        {!conversation.messages.length ? <section className="chat-welcome"><div className="chat-welcome-mark"><Dna size={38} strokeWidth={1.4}/></div><h1>开始生信分析</h1><div className="chat-starters"><button disabled={busy || loading} onClick={() => file.current?.click()}><Upload size={17}/>导入实验数据</button><button disabled={busy || loading} onClick={() => directory.current?.click()}><FolderOpen size={17}/>导入实验目录</button><button disabled={busy || loading} onClick={() => setExamplePicker(true)}><Database size={17}/>选择附件样例</button></div><div className="chat-examples"><span>可以这样问</span>{examplePrompts.map(prompt=><button key={prompt} disabled={busy||loading} onClick={()=>setInput(prompt)}>{prompt}</button>)}</div></section> : <div className="chat-transcript">{conversation.messages.map((message, index) => {
          if (message.role === 'user') turn++;
          const next = conversation.messages[index + 1];
          const notice = !next || next.role === 'user' ? conversation.replyNotices?.[turn] : undefined;
          const waiting = !next && conversation.awaitingReply && !runningTool?.file;
          const parts = message.role === 'user' ? messageParts(message.content ?? '') : transcript.prose.get(index) ?? [];
          const calls = message.tool_calls?.filter(call => {
            const event = transcript.byId.get(call.id);
            return event && event.state !== 'running' && (!event.file || event.state === 'error');
          }) ?? [];
          const archived = transcript.archived.get(index);
          return <Fragment key={index}>
            {(parts.length > 0 || calls.length > 0) && <div className={`chat-message ${message.role}`}>
              {message.role === 'assistant' && <Dna className="chat-avatar" size={22}/>}
              <div>{parts.length > 0 && <MessageText parts={parts} onOpen={showRoute}/>}
                {calls.map(call => {
                  const event = transcript.byId.get(call.id)!;
                  return <div className="tool-step" key={call.id}>
                    {event.state === 'done' ? <Check size={14}/> : <Settings2 size={14}/>}
                    <span>{toolLabels[call.function.name] || call.function.name}{event.detail && ` · ${event.detail}`}</span>
                    {event.url && safeAppLink(event.url) && <a href={safeAppLink(event.url)} onClick={e=>{e.preventDefault();showRoute(event.url!);}}>打开<ArrowUpRight size={12}/></a>}
                  </div>;
                })}
              </div>
            </div>}
            {archived && <ChatFiles files={archived} runFiles={() => transcript.filesAtTurn(index)} conversationId={conversation.id} datasets={datasets} selectedDatasetId={selectedDataset?.id}/>}
            {(waiting || notice) && <div className={`chat-message assistant chat-reply-status${notice?.state === 'error' ? ' failed' : ''}`} role={notice?.state === 'error' ? 'alert' : 'status'}>
              <Dna className="chat-avatar" size={22} aria-hidden="true"/>
              <span>{waiting && <LoaderCircle className="spinning" size={15} aria-hidden="true"/>}
                {notice?.text ?? (runningTool ? `正在运行 · ${toolLabels[runningTool.name] || runningTool.name}` : message.pending ? '正在继续生成…' : '正在思考…')}
                {notice && !next && !busy && <button type="button" className="text-link" onClick={() => void send(true)}>继续生成</button>}
              </span>
            </div>}
          </Fragment>;
        })}</div>}
      </div>
      <div className="chat-compose-area">
        {!apiKey && <div className="chat-connection"><span>尚未配置模型 API，对话功能暂不可用；案例和其他页面不受影响。</span><button className="text-link" onClick={openSettings}>配置模型 API</button></div>}
        {error && <div className="chat-error" role="alert"><span>{error}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setError('')}><X size={15}/></button></div>}
        {conversation.skillId && <div className="chat-skill-strip"><Package size={14}/><span>本轮技能：{skillCatalog.find(skill => skill.id === conversation.skillId)?.name ?? conversation.skillId}</span><button disabled={busy} onClick={()=>navigate('skills')}>管理技能</button><button disabled={busy} aria-label="取消本轮指定技能" onClick={()=>{const next = {...conversation,skillId:undefined};if(next.messages.length)void persist(next).catch(reason=>setError(String(reason.message)));else setConversation(next);}}>取消指定<X size={12}/></button></div>}
        {!!datasets.length && <div className="chat-data-strip"><Database size={14}/><label>
          <span>当前数据</span>
          <select aria-label="当前数据" disabled={busy} value={selectedDataset?.id ?? ''} onChange={event => void selectForChat(event.target.value)}>
            <option disabled value="">选择已导入的数据</option>
            {datasets.map(data => <option key={data.id} value={data.id}>{data.name}</option>)}
          </select></label>
          {selectedDataset && <button type="button" className="text-link" disabled={busy} onClick={() => setManifest(selectedDataset)}>查看文件清单</button>}
        </div>}
        {manifest && <DatasetFiles key={manifest.id} dataset={manifest} onClose={() => setManifest(null)} onRemoved={clearRemovedDataset}/>}
        {progress && <div className="data-import-progress"><progress aria-label="文件导入进度" value={progress.loadedBytes} max={Math.max(1, progress.totalBytes)}/>
          <span role="status">{progress.completedFiles}/{progress.totalFiles} 个文件 · {formatBytes(progress.loadedBytes)} / {formatBytes(progress.totalBytes)}</span>
          <button type="button" className="text-link" onClick={() => importAbort.current?.abort()}>取消导入</button></div>}
        <ChatFiles key={conversation.id} files={transcript.latest} runFiles={() => transcript.filesAtTurn()} conversationId={conversation.id} datasets={datasets} selectedDatasetId={selectedDataset?.id}/>
        <form className="chat-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
          <textarea aria-label="分析要求" placeholder="描述你的数据或分析需求…" value={input} onChange={event => setInput(event.target.value)} maxLength={12000} disabled={loading} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }}/>
          <div className="chat-compose-actions"><div className="chat-import-actions">
            <button type="button" aria-label="导入数据文件" disabled={busy || loading} onClick={() => file.current?.click()}><Plus size={16}/>文件</button>
            <button type="button" aria-label="导入数据文件夹" disabled={busy || loading} onClick={() => directory.current?.click()}><FolderOpen size={16}/>文件夹</button>
          </div>{busy && conversation.awaitingReply ? <button type="button" className="chat-send" aria-label="停止生成" onClick={() => abort.current?.abort()}><Square size={15}/></button> : <button type="submit" className="chat-send" aria-label="发送" disabled={busy || loading || !input.trim()}><ArrowUp size={19}/></button>}</div>
        </form><p className="chat-footnote">{desktop ? '原始文件保存在本机。' : '文件保存在此浏览器，表格在当前设备检查。'}</p>
      </div>
      <input ref={file} type="file" multiple hidden aria-label="选择分析数据" onChange={chooseFiles}/>
      <input ref={directory} type="file" multiple {...{webkitdirectory: ''}} hidden aria-label="选择实验目录" onChange={chooseFiles}/>
      </section>
      {view==='tutorial'&&<Tutorial/>}
      {view==='genomes'&&<Suspense fallback={<p role="status" className="genome-loading">正在载入参考基因组…</p>}><ReferenceGenomes/></Suspense>}
      {view==='environments'&&<Suspense fallback={<p role="status" className="genome-loading">正在载入环境配置…</p>}><Environments/></Suspense>}
      {view==='skills'&&<Suspense fallback={<p role="status" className="genome-loading">正在载入技能库…</p>}><SkillStore onUse={useSkill} agentBusy={busy || loading}/></Suspense>}
      {view==='omics'&&<section className="analysis-hub" aria-label="案例与图表">
        {initialRoute.request.plan&&<p className="retired-plot-note" role="status">表格绘图模块已移除，此旧方案不再提供确认或生成入口。已有结果仍可从运行记录查看。</p>}
        <Suspense fallback={<p role="status" className="genome-loading">正在载入案例…</p>}><OmicsResources key={routeKey} initialTopic={initialRoute.request.case} onCaseChange={id=>showRoute(`/?view=omics&case=${id}`)} onNavigate={navigate}/></Suspense>
      </section>}
      {view==='history'&&<RunHistory key={routeKey} initialRunId={initialRoute.request.run} initialScriptRunId={initialRoute.request.scriptRun} conversationId={conversation.id}/>}
      <V1ExamplePicker open={examplePicker} onClose={()=>setExamplePicker(false)} onImported={dataset=>{void selectForChat(dataset.id);}} onCase={id=>showRoute(`/?view=omics&case=${id}`)}/>
    </main>
    <dialog ref={dialog} className="model-dialog" onCancel={closeSettings}>
      <div className="model-dialog-heading"><Dna size={23}/><h2>{apiKey ? '模型设置' : '配置 API Key'}</h2><button className="icon-button" aria-label="关闭模型设置" onClick={closeSettings}><X size={19}/></button></div>
      <p>选择模型提供商并填写该平台的 API Key。</p>
      <form onSubmit={event => { event.preventDefault(); saveSettings(); }}>
        <label className="field"><span>模型提供商</span><select value={provider} onChange={event => {
          const next = event.target.value as Provider;
          try {restoreSettings(savedSettings(next));}
          catch {restoreSettings({provider:next,key:'',remember:false,model:providers[next].model,workspace:''});}
          setError('');
        }}>{Object.entries(providers).map(([id,item])=><option value={id} key={id}>{item.name}</option>)}</select></label>
        <label className="field"><span>{providers[provider].name} API Key</span><input type="password" autoComplete="off" placeholder="粘贴此平台的 API Key" value={apiKey} onChange={event => setApiKey(event.target.value)} required/></label>
        <label className="field"><span>模型 ID</span><input list="provider-models" value={model} onChange={event => setModel(event.target.value)} placeholder={providers[provider].model} required/><datalist id="provider-models">{providers[provider].models.map(name=><option key={name} value={name}/>)}</datalist></label>
        {provider==='qwen'&&<label className="field"><span>业务空间 ID（可选）</span><input value={workspace} onChange={event=>setWorkspace(event.target.value)} placeholder="llm-…"/></label>}
        <p className="model-storage-note">{providers[provider].note}</p>
        <label className="remember-key"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)}/>在{storageLocation}记住 API Key</label>
        <p className="model-storage-note">{desktop ? '桌面应用直接连接所选模型平台。模型会收到对话、所查询的文件清单和必要的数据预览，原始数据保存在本机。勾选后，密钥保存在本机。关闭窗口会清除未勾选的密钥。' : '未勾选时，密钥仅保留在当前标签会话。密钥经本站 API 转发至所选官方平台，本站不持久保存密钥。模型接收对话、所查询的文件清单和必要的数据预览。原始数据保存在此浏览器，表格在当前设备检查。'}</p>
        {error && <p className="model-error" role="alert">{error}</p>}
        <button className="button primary full-width" type="submit">保存设置</button>
      </form>
      <div className="model-dialog-links"><a href={providers[provider].keys} target="_blank" rel="noopener noreferrer">获取 API Key ↗</a><a href={providers[provider].docs} target="_blank" rel="noopener noreferrer">官方 API 文档 ↗</a></div>
    </dialog>
  </div>;
}
