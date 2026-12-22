import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ResolvedModel } from '../config.js';
import type { Completion, CompletionRequest, Msg, ToolCall } from '../types.js';

/**
 * Fields some providers require back on later requests: DeepSeek/Kimi reasoning,
 * OpenRouter reasoning_details, Gemini thought signatures inside tool_calls.
 */
type Native = { reasoning_content?: string; reasoning_details?: unknown[]; tool_calls?: any[] };

export function toOpenAI(system: string, messages: Msg[], alias: string): any[] {
  const out: any[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'tool') {
      for (const r of m.results) {
        out.push({ role: 'tool', tool_call_id: r.id, content: (r.isError ? 'ERROR: ' : '') + (r.content || '(no output)') });
      }
    } else {
      const native = m.native?.alias === alias ? (m.native.data as Native) : undefined;
      const msg: any = { role: 'assistant', content: m.text || (m.toolCalls.length ? null : '(no response)') };
      if (m.toolCalls.length) {
        msg.tool_calls =
          native?.tool_calls ??
          m.toolCalls.map((c) => ({
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.input) },
          }));
      }
      if (native?.reasoning_content) msg.reasoning_content = native.reasoning_content;
      if (native?.reasoning_details) msg.reasoning_details = native.reasoning_details;
      out.push(msg);
    }
  }
  return out;
}

export async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body as any) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trimEnd();
      buffer = buffer.slice(nl + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  buffer += decoder.decode();
  if (buffer.startsWith('data:')) yield buffer.slice(5).trim();
}

function headers(model: Pick<ResolvedModel, 'apiKey' | 'headers'>): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(model.apiKey ? { authorization: `Bearer ${model.apiKey}` } : {}),
    ...model.headers,
  };
}

async function errorText(res: Response): Promise<string> {
  const raw = await res.text().catch(() => '');
  try {
    const j = JSON.parse(raw);
    const err = (Array.isArray(j) ? j[0] : j)?.error;
    return String(err?.message ?? err ?? raw).slice(0, 800);
  } catch {
    return raw.slice(0, 800);
  }
}

const RETRIES = 3;

async function post(model: ResolvedModel, body: unknown, signal: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response | undefined;
    let failure: string;
    try {
      res = await fetch(`${model.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: headers(model),
        body: JSON.stringify(body),
        signal,
      });
      if (res.ok && res.body) return res;
      failure = `HTTP ${res.status}: ${await errorText(res)}`;
    } catch (e: any) {
      if (signal.aborted) throw e;
      failure = `cannot reach ${model.baseUrl} (${e.cause?.code ?? e.message})`;
    }
    const retryable = !res || res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= RETRIES) throw new Error(`${model.alias}: ${failure}`);
    const after = Number(res?.headers.get('retry-after'));
    await sleep(Math.min(after > 0 ? after * 1000 : 1000 * 2 ** attempt, 30_000), undefined, { signal });
  }
}

export async function completeOpenAI(model: ResolvedModel, req: CompletionRequest): Promise<Completion> {
  const body = {
    model: model.model,
    messages: toOpenAI(req.system, req.messages, model.alias),
    stream: true,
    stream_options: { include_usage: true },
    ...(req.tools.length
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.schema },
          })),
        }
      : {}),
    ...(model.maxTokens ? { max_tokens: model.maxTokens } : {}),
    ...(model.effort ? { reasoning_effort: model.effort } : {}),
    ...model.extraBody,
  };
  const res = await post(model, body, req.signal);

  let text = '';
  let reasoning = '';
  const details: any[] = [];
  const calls: any[] = [];
  const byIndex = new Map<number, any>();
  let finish: string | undefined;
  let usage: any;

  for await (const data of sse(res.body!)) {
    if (data === '[DONE]') break;
    if (!data) continue;
    let chunk: any;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    if (chunk.error) throw new Error(`${model.alias}: ${chunk.error.message ?? JSON.stringify(chunk.error)}`);
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content;
      req.onText(delta.content);
    }
    if (delta.reasoning_content) reasoning += delta.reasoning_content;
    if (Array.isArray(delta.reasoning_details)) mergeDetails(details, delta.reasoning_details);
    for (const tc of delta.tool_calls ?? []) {
      const index = tc.index ?? (tc.id ? calls.length : Math.max(calls.length - 1, 0));
      let call = byIndex.get(index);
      // Some gateways reuse index 0 for every parallel call; a new id means a new call.
      if (!call || (tc.id && call.id && tc.id !== call.id)) {
        call = { type: 'function', function: { name: '', arguments: '' } };
        byIndex.set(index, call);
        calls.push(call);
      }
      const { index: _i, function: fn, ...rest } = tc;
      for (const [k, v] of Object.entries(rest)) if (v != null && v !== '') call[k] = v;
      if (fn?.name && call.function.name !== fn.name) call.function.name += fn.name;
      if (fn?.arguments) {
        call.function.arguments += typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
      }
    }
  }

  if (!finish && !text && !calls.length) throw new Error(`${model.alias}: the server closed the connection without a reply.`);

  // A length stop can leave the last call's JSON cut off, so none of them are trusted.
  const truncated = finish === 'length';
  const valid = truncated ? [] : calls;
  const toolCalls: ToolCall[] = valid.map((c) => {
    c.id ||= `call_${randomUUID().slice(0, 12)}`;
    const raw = c.function.arguments.trim();
    let input: Record<string, unknown> = {};
    let inputError: string | undefined;
    try {
      const parsed = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed;
      else inputError = 'arguments must be a JSON object';
    } catch (e: any) {
      inputError = `arguments are not valid JSON: ${e.message}`;
    }
    // Replaying broken JSON makes some servers reject the whole conversation.
    if (inputError || !raw) c.function.arguments = '{}';
    return { id: c.id, name: c.function.name, input, inputError };
  });

  const native: Native = {
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(details.length ? { reasoning_details: details } : {}),
    ...(valid.length ? { tool_calls: valid } : {}),
  };
  const cacheRead = usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0;
  return {
    text,
    toolCalls,
    native: Object.keys(native).length ? native : undefined,
    usage: {
      input: Math.max((usage?.prompt_tokens ?? 0) - cacheRead, 0),
      output: usage?.completion_tokens ?? 0,
      cacheRead,
      cacheWrite: 0,
    },
    warning: truncated
      ? 'The reply was cut off by the output token limit. Raise "maxTokens" for this model if needed.'
      : finish === 'content_filter'
        ? "The provider's content filter blocked the reply."
        : undefined,
  };
}

/** Streamed reasoning_details arrive as fragments sharing an index; join them back into whole blocks. */
function mergeDetails(into: any[], parts: any[]): void {
  for (const p of parts) {
    const prev = into.find((d) => d.index !== undefined && d.index === p.index && d.type === p.type);
    if (!prev) {
      into.push({ ...p });
      continue;
    }
    for (const [k, v] of Object.entries(p)) {
      if (['text', 'summary', 'data'].includes(k) && typeof v === 'string') prev[k] = (prev[k] ?? '') + v;
      else if (v != null) prev[k] = v;
    }
  }
}

export type ListedModel = { id: string; contextWindow?: number; price?: { input: number; output: number } };

export async function listOpenAIModels(baseUrl: string, apiKey?: string): Promise<ListedModel[]> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
    headers: headers({ apiKey }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await errorText(res)}`);
  const json: any = await res.json();
  const list: any[] = Array.isArray(json) ? json : (json.data ?? []);
  return list
    .map((m) => {
      // OpenRouter publishes per-token prices and context length here.
      const input = Number(m.pricing?.prompt) * 1e6;
      const output = Number(m.pricing?.completion) * 1e6;
      return {
        id: String(m.id).replace(/^models\//, ''),
        contextWindow: typeof m.context_length === 'number' ? m.context_length : undefined,
        price: input >= 0 && output >= 0 ? { input, output } : undefined,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}
