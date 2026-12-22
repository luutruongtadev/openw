import Anthropic from '@anthropic-ai/sdk';
import type { ResolvedModel } from '../config.js';
import type { Completion, CompletionRequest, Msg, ToolCall } from '../types.js';

function client(model: ResolvedModel): Anthropic {
  if (model.baseUrl && !model.apiKey) {
    // Without this the SDK would send ANTHROPIC_API_KEY from the environment to a third party.
    throw new Error(`Model "${model.alias}" uses a custom baseUrl, so its provider needs an apiKey.`);
  }
  return new Anthropic({
    ...(model.apiKey ? { apiKey: model.apiKey, authToken: null } : {}),
    ...(model.baseUrl ? { baseURL: model.baseUrl } : {}),
    // The SDK sends keys as a bearer token; some compatible servers only read x-api-key.
    defaultHeaders: { ...(model.baseUrl ? { 'x-api-key': model.apiKey } : {}), ...model.headers },
  });
}

export function toAnthropic(messages: Msg[], alias: string): Anthropic.MessageParam[] {
  return messages.map((m): Anthropic.MessageParam => {
    if (m.role === 'user') return { role: 'user', content: m.content };
    if (m.role === 'tool') {
      return {
        role: 'user',
        content: m.results.map((r) => ({
          type: 'tool_result' as const,
          tool_use_id: r.id,
          content: r.content || '(no output)',
          is_error: r.isError ?? false,
        })),
      };
    }
    if (m.native?.alias === alias) return { role: 'assistant', content: m.native.data as Anthropic.ContentBlockParam[] };
    const content: Anthropic.ContentBlockParam[] = [];
    if (m.text.trim()) content.push({ type: 'text', text: m.text });
    for (const c of m.toolCalls) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input });
    if (!content.length) content.push({ type: 'text', text: '(no response)' });
    return { role: 'assistant', content };
  });
}

export async function completeAnthropic(model: ResolvedModel, req: CompletionRequest): Promise<Completion> {
  const params = {
    model: model.model,
    max_tokens: model.maxTokens ?? 32000,
    system: req.system,
    messages: toAnthropic(req.messages, model.alias),
    ...(req.tools.length
      ? {
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.schema as Anthropic.Tool.InputSchema,
          })),
        }
      : {}),
    cache_control: { type: 'ephemeral' },
    ...(model.effort ? { output_config: { effort: model.effort } } : {}),
    ...model.extraBody,
  } as Anthropic.MessageStreamParams;

  const stream = client(model).messages.stream(params, { signal: req.signal });
  stream.on('text', (delta) => req.onText(delta));
  let message: Anthropic.Message;
  try {
    message = await stream.finalMessage();
  } catch (e) {
    if (req.signal.aborted) throw e;
    if (e instanceof Anthropic.AuthenticationError) throw new Error(`The API key for "${model.alias}" is not valid (401).`);
    if (e instanceof Anthropic.NotFoundError) throw new Error(`Model "${model.model}" was not found (404).`);
    if (e instanceof Anthropic.RateLimitError) throw new Error(`"${model.alias}" is rate limited (429): ${e.message}`);
    if (e instanceof Anthropic.APIConnectionError) throw new Error(`Cannot reach the API for "${model.alias}": ${e.message}`);
    throw e;
  }

  const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  // Only a clean tool_use stop guarantees complete tool inputs.
  const usable = message.stop_reason === 'tool_use';
  const toolCalls: ToolCall[] = usable
    ? message.content.flatMap((b) =>
        b.type === 'tool_use' ? [{ id: b.id, name: b.name, input: b.input as Record<string, unknown> }] : [],
      )
    : [];
  const hasDroppedCalls = !usable && message.content.some((b) => b.type === 'tool_use');

  let warning: string | undefined;
  if (message.stop_reason === 'refusal') warning = 'The model declined this request. Try another one with /model.';
  else if (message.stop_reason === 'max_tokens') warning = 'The reply was cut off by the output token limit. Raise "maxTokens" for this model if needed.';
  else if (message.stop_reason && !['end_turn', 'tool_use', 'stop_sequence'].includes(message.stop_reason)) {
    warning = `The model stopped unexpectedly: ${message.stop_reason}`;
  }
  const u = message.usage;
  return {
    text,
    toolCalls,
    native: hasDroppedCalls || !message.content.length || message.stop_reason === 'refusal' ? undefined : message.content,
    usage: {
      input: u.input_tokens,
      output: u.output_tokens,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
    },
    warning,
  };
}

export async function listAnthropicModels(apiKey?: string, baseUrl?: string): Promise<{ id: string; contextWindow?: number }[]> {
  const c = client({ alias: 'setup', provider: '', model: '', type: 'anthropic', apiKey, baseUrl });
  const out: { id: string; contextWindow?: number }[] = [];
  for await (const m of c.models.list()) out.push({ id: m.id, contextWindow: m.max_input_tokens ?? undefined });
  return out;
}
