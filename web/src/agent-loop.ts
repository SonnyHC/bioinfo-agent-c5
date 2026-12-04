import { safeAppLink } from './navigation';
import { prepareFileWrite, writeChatFileTool, type ChatFileEdit, type FileDraft } from './chat-files';

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  imageDataUrl?: string;
  reasoning_content?: string;
  provider?: string;
  model?: string;
  finishReason?: string;
  pending?: 'text' | 'tools';
}
export interface ToolEvent { id: string; name: string; state: 'running' | 'done' | 'error'; detail?: string; url?: string; file?: ChatFileEdit; runId?: string }
export interface ToolExecutionContext {
  files: Readonly<Record<string, string>>;
  progress: (update: { detail?: string; runId?: string }) => Promise<void>;
}

function parseArguments(call: ToolCall): Record<string, unknown> {
  const args = JSON.parse(call.function.arguments);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数必须是对象。');
  return args;
}

// Only acknowledgements persisted after successful chunks can restore a draft.
function restoredDrafts(messages: Message[]) {
  const drafts = new Map<string, FileDraft>();
  const calls = new Map<string, ToolCall>();
  for (const message of messages) {
    if (message.role === 'user') { drafts.clear(); calls.clear(); }
    for (const call of message.tool_calls ?? []) {
      if (call.function.name === writeChatFileTool) calls.set(call.id, call);
    }
    if (message.role !== 'tool') continue;
    const call = calls.get(message.tool_call_id ?? '');
    if (!call) continue;
    try {
      const result = JSON.parse(message.content ?? '{}');
      if (result.error || typeof result.name !== 'string') continue;
      if (!result.nextPart) { drafts.delete(result.name); continue; }
      const {name, content, part} = parseArguments(call);
      if (name !== result.name || typeof content !== 'string' || result.nextPart !== Number(part) + 1) continue;
      const draft = drafts.get(result.name) ?? {parts:[]};
      if (part !== draft.parts.length + 1) continue;
      draft.parts.push(content);
      drafts.set(result.name, draft);
    } catch { /* Older tool errors may contain plain text. */ }
  }
  return drafts;
}

function continuationInstruction(pending: Message['pending'], drafts: Map<string, FileDraft>) {
  const lines = [];
  if (pending === 'text') lines.push('上一条回答因输出长度中断。紧接已给出的最后一个字续写到完成，保留换行和缩进。不要重述开头或已完成的内容。');
  if (pending === 'tools') lines.push('上一次工具参数因输出长度中断，该批调用未执行。请重新发出完整调用。长脚本从下一段开始使用较短的 part 和 final 分段写入，每次只发一段。');
  for (const [name, draft] of drafts) {
    lines.push(`文件 ${JSON.stringify(name)} 等待第 ${draft.parts.length + 1} 段，上段结尾为 ${JSON.stringify(draft.parts.at(-1)?.slice(-1000))}。请通过文件工具继续直至 final=true。`);
  }
  return lines.length ? lines.join('\n') : undefined;
}

// Providers sometimes repeat a passage at the continuation boundary. A long
// exact suffix/prefix match is removed, preserving ordinary short repetitions.
function appendSegment(previous: string, segment: string) {
  if (!previous || !segment) return previous + segment;
  if (segment.length >= 16 && previous.endsWith(segment)) return previous;
  const last = previous.slice(-segment.length);
  const pattern = segment + '\u0000' + last;
  const match = new Uint32Array(pattern.length);
  for (let i = 1; i < pattern.length; i++) {
    let j = match[i - 1];
    while (j && pattern[i] !== pattern[j]) j = match[j - 1];
    if (pattern[i] === pattern[j]) j++;
    match[i] = j;
  }
  const overlap = match[match.length - 1];
  return previous + segment.slice(overlap >= 16 ? overlap : 0);
}

export async function runAgent(options: {
  messages: Message[];
  fileContents?: Readonly<Record<string, string>>;
  maxToolRounds?: number;
  request: (messages: Message[], instruction?: string) => Promise<Message>;
  execute: (name: string, args: Record<string, unknown>, context: ToolExecutionContext) => Promise<unknown>;
  changed: (messages: Message[], event?: ToolEvent, awaiting?: boolean) => Promise<void>;
  signal: AbortSignal;
}) {
  const messages = [...options.messages];
  const fileContents = new Map(Object.entries(options.fileContents ?? {}));
  const drafts = restoredDrafts(messages);
  const readCursors = new Map<string, number | null>();
  const callIds = new Set(messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? []));
  let ordinaryToolRounds = 0;
  let stalled = 0;
  let lastSegment: string | undefined;
  const maxToolRounds = options.maxToolRounds ?? 6;
  while (ordinaryToolRounds <= maxToolRounds) {
    options.signal.throwIfAborted();
    const last = messages.at(-1);
    const partial = last?.pending ? last : undefined;
    const response = await options.request(messages, continuationInstruction(partial?.pending, drafts));
    options.signal.throwIfAborted();
    if (response.role !== 'assistant' || (response.content != null && typeof response.content !== 'string')) throw new Error('模型返回格式无效，请重试。');
    const { finishReason, ...answer } = response;
    const previous = partial?.content ?? '';
    const segment = answer.content ?? '';
    const repeated = Boolean(partial && segment && lastSegment === segment);
    const content = repeated ? previous : appendSegment(previous, segment);
    if (finishReason === 'length') {
      const pending = answer.tool_calls?.length ? 'tools' : 'text';
      const checkpoint: Message = {role:'assistant', content, pending,
        ...(typeof answer.reasoning_content === 'string' ? {reasoning_content:answer.reasoning_content,provider:answer.provider,model:answer.model} : {})};
      if (partial) messages[messages.length - 1] = checkpoint;
      else messages.push(checkpoint);
      await options.changed([...messages], undefined, true);
      lastSegment = segment;
      if (pending === 'tools' || content === previous) stalled++;
      else stalled = 0;
      if (stalled >= 2) throw new Error(pending === 'tools' ? '工具参数再次中断，点击继续生成可重新请求。' : '模型本段没有新增正文，点击继续生成可接着写。');
      continue;
    }
    if (finishReason && !['stop','tool_calls','function_call'].includes(finishReason)) {
      throw new Error('模型提前结束了回复，点击继续生成可重新请求。');
    }
    const requestedCalls = answer.tool_calls ?? [];
    if(ordinaryToolRounds===maxToolRounds && requestedCalls.length)break;
    if (!Array.isArray(requestedCalls) || requestedCalls.length > 6 || requestedCalls.some(call => !call || typeof call.id !== 'string' || !call.id || !call.function || typeof call.function.arguments !== 'string')) throw new Error('模型工具调用格式无效，请重试。');
    if (!requestedCalls.length && drafts.size) {
      if (++stalled >= 2) throw new Error('脚本还有分段待写入，点击继续生成可从上一段接着写。');
      continue;
    }
    if (!requestedCalls.length && !content.trim()) throw new Error('模型本次没有返回正文，点击继续生成可重试。');
    stalled = 0;
    lastSegment = undefined;
    // Some providers restart their tool-call numbering on each model request.
    const calls = requestedCalls.map(call => {
      const id = callIds.has(call.id) ? crypto.randomUUID() : call.id;
      callIds.add(id);
      return id === call.id ? call : { ...call, id };
    });
    const complete = {...answer, content:content || null, ...(calls.length ? {tool_calls:calls} : {})};
    if (partial) messages[messages.length - 1] = complete;
    else messages.push(complete);
    if (!calls.length) { await options.changed([...messages], undefined, false); return messages; }

    // Always finish every call/result pair before the next model request. A
    // staged chunk advances the file cursor without consuming a tool round.
    let chunkAdvanced = false;
    for (const call of calls) {
      const event: ToolEvent = { id: call.id, name: call.function.name, state: 'running' };
      let result: unknown;
      let imageDataUrl: string | undefined;
      let args: Record<string, unknown> = {};
      let write: ReturnType<typeof prepareFileWrite> | undefined;
      let argumentError: unknown;
      try {
        options.signal.throwIfAborted();
        args = parseArguments(call);
        if (call.function.name === writeChatFileTool) {
          write = prepareFileWrite(args, drafts, fileContents);
          if (write.file) event.file = write.file;
        }
      } catch (error) { argumentError = error; }
      if (!argumentError) await options.changed([...messages], { ...event }, true);
      try {
        options.signal.throwIfAborted();
        if (argumentError) throw argumentError;
        if (event.file) {
          const { name, content, added, removed } = event.file;
          fileContents.set(name, content);
          if (drafts.delete(name)) chunkAdvanced = true;
          result = { name, added, removed };
        } else if (write?.chunk) {
          const {name, content, part} = write.chunk;
          const draft = drafts.get(name) ?? {parts:[]};
          draft.parts.push(content);
          drafts.set(name, draft);
          chunkAdvanced = true;
          result = {name, nextPart:part + 1};
          event.detail = `${name} · 已暂存第 ${part} 段`;
        } else {
          if (call.function.name === 'bio_run_script' && drafts.size) {
            throw new Error('这些文件还在分段写入，请先完成 final=true，再运行：' + [...drafts.keys()].join('、'));
          }
          result = await options.execute(call.function.name, args, {
            files: Object.fromEntries(fileContents),
            progress: async update => {
              Object.assign(event, update);
              await options.changed([...messages], {...event}, true);
            },
          });
          if (result && typeof result === 'object') {
            if ('imageDataUrl' in result && typeof result.imageDataUrl==='string') {
              imageDataUrl=result.imageDataUrl;
              const {imageDataUrl:_image,...rest}=result;
              result=rest;
            }
            const page=result as {nextOffset?:number|null;location?:string;path?:string;fileIndex?:number};
            if (['bio_read_word_document','bio_read_file','bio_list_dataset_files','bio_list_datasets'].includes(call.function.name) && 'nextOffset' in page) {
              const {offset=0,readingNotes:_notes,...query}=args;
              const key=JSON.stringify([call.function.name,Object.entries(query).sort(([a],[b])=>a.localeCompare(b))]);
              const expected=readCursors.get(key);
              if(typeof offset==='number' && (expected===undefined || expected===offset) &&
                (page.nextOffset===null || (typeof page.nextOffset==='number' && page.nextOffset>offset))){
                // Different files, row selections, or real advancing cursors are work even when each result is a single page.
                if(expected===undefined || (expected===offset && offset>0))chunkAdvanced=true;
                readCursors.set(key,page.nextOffset??null);
              }
              event.detail=page.location || page.path;
            }
          }
        }
        event.state = 'done';
        if (result && typeof result === 'object' && 'workbenchUrl' in result && typeof result.workbenchUrl === 'string') event.url = safeAppLink(result.workbenchUrl);
      } catch (error) {
        event.state = 'error';
        event.detail = options.signal.aborted ? '已停止' : error instanceof Error ? error.message : '工具执行失败。';
        result = { error: event.detail };
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result), ...(imageDataUrl?{imageDataUrl}:{}) });
      await options.changed([...messages], event, true);
    }
    if (!chunkAdvanced) ordinaryToolRounds++;
  }
  throw new Error('已达到本轮工具调用上限，点击继续生成可接着处理。');
}
