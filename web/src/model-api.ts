import type { Message } from './agent-loop';
import type { ModelSettings } from './model-settings';

const encoder = new TextEncoder();
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const bodyLimit = 512_000;
const messageLimit = 100;

function excerpt(source: string, length: number) {
  if (source.length <= length) return source;
  return source.slice(0, Math.floor(length / 4)) + '\n[…中段保存在本地对话中…]\n' + source.slice(-Math.floor(length * 3 / 4));
}

function wireMessage(message: Message, compact = false): Message {
  const {role, content, tool_calls, tool_call_id, reasoning_content, provider, model} = message;
  const limit = compact ? 6000 : message.pending ? 16_000 : Infinity;
  const value: Message = {role, content:content ? excerpt(content, limit) : content};
  if (tool_calls?.length) value.tool_calls = tool_calls.map(call => {
    if (!compact || call.function.arguments.length <= 6000) return call;
    return {...call, function:{...call.function, arguments:JSON.stringify({excerpt:excerpt(call.function.arguments, 1500)})}};
  });
  if (tool_call_id) value.tool_call_id = tool_call_id;
  if(message.imageDataUrl) value.imageDataUrl=message.imageDataUrl;
  if (reasoning_content !== undefined) {
    value.reasoning_content = compact ? excerpt(reasoning_content, 2000) : reasoning_content;
    value.provider = provider;
    value.model = model;
  }
  return value;
}

// Keep the full transcript in IndexedDB. The provider gets recent complete turns,
// and the current question plus complete call/result pairs from its active turn.
export function modelRequestBody(settings: ModelSettings, messages: Message[], tools: unknown[], instruction?: string, budget = bodyLimit) {
  const body = {apiKey:settings.key, model:settings.model, provider:settings.provider, workspace:settings.workspace, tools, messages:[] as Message[]};
  const system = messages.filter(message => message.role === 'system').map(message => wireMessage(message));
  const turns: Message[][] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (!turns.length || message.role === 'user') turns.push([]);
    // Empty checkpoints for a truncated tool call are local progress records.
    if (message.pending && !message.content && !message.tool_calls?.length) continue;
    turns[turns.length - 1].push(message);
  }
  const active = turns.pop() ?? [];
  // Only the current visual tool batch needs pixels. Older messages retain the file/page reference.
  const latestBatch = active.map(m=>m.role).lastIndexOf('assistant');
  for (let i=0;i<active.length;i++) if(active[i].imageDataUrl && (i<latestBatch || !settings.vision)) {
    const {imageDataUrl:_image,...plain}=active[i];active[i]=plain;
  }
  for (const turn of turns) for(let i=0;i<turn.length;i++) if(turn[i].imageDataUrl){
    const {imageDataUrl:_image,...plain}=turn[i];turn[i]=plain;
  }
  const question = active[0]?.role === 'user' ? [wireMessage(active.shift()!)] : [];
  const hint: Message[] = instruction ? [{role:'user', content:instruction}] : [];
  const fixed = [...system, ...question, ...hint];
  let count = fixed.length;
  let used = byteLength({...body, messages:fixed});
  if (used > bodyLimit || count > messageLimit) throw new Error('当前问题及所选技能超过单次请求容量，请缩短问题或更换技能。');

  function fit(group: Message[], compact = false, available = budget) {
    if (count + group.length > messageLimit) return;
    const projected = group.map(message => wireMessage(message, compact));
    // Each added array item needs at most one separator byte.
    const size = projected.reduce((total, item) => total + byteLength(item) + 1, 0);
    if (used + size > available) return;
    used += size;
    count += group.length;
    return projected;
  }

  const pairs: Message[][] = [];
  for (const message of active) {
    if (message.role !== 'tool' || !pairs.length) pairs.push([]);
    pairs[pairs.length - 1].push(message);
  }
  const current: Message[][] = [];
  for (let index = pairs.length - 1; index >= 0; index--) {
    const group = fit(pairs[index]) ?? fit(pairs[index], true)
      ?? (index === pairs.length - 1 ? fit(pairs[index], true, bodyLimit) : undefined);
    if (!group && index === pairs.length - 1) throw new Error('当前问题和最新工具结果超过单次请求容量，请缩短问题。');
    if (!group) break;
    current.unshift(group);
  }
  const history: Message[][] = [];
  for (let index = turns.length - 1; index >= 0; index--) {
    const group = fit(turns[index]) ?? fit(turns[index], true);
    if (!group) break;
    history.unshift(group);
  }
  body.messages = [...system, ...history.flat(), ...question, ...current.flat(), ...hint];
  return body;
}

export async function requestModel(settings: ModelSettings, messages: Message[], tools: unknown[], signal: AbortSignal, instruction?: string): Promise<Message> {
  let budget = bodyLimit;
  let previousSize = Infinity;
  while (true) {
    const body = modelRequestBody(settings, messages, tools, instruction, budget);
    const serialized = JSON.stringify(body);
    const size = encoder.encode(serialized).length;
    if (size >= previousSize) throw new Error('当前问题及所选技能超过模型输入窗口，请缩短问题或更换模型。');
    const response = await fetch('/api/chat', {method:'POST',headers:{'Content-Type':'application/json'}, body:serialized,signal});
    const data = await response.json().catch(() => ({}));
    if (data.code === 'context_length') {
      previousSize = size;
      budget = Math.floor(size / 2);
      continue;
    }
    if (!response.ok || !data.message) throw new Error(data.error || `模型请求失败（${response.status}），请检查模型连接。`);
    return {...data.message, finishReason:data.finishReason, provider:settings.provider, model:settings.model};
  }
}
