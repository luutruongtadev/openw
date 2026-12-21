export type ToolCall = { id: string; name: string; input: Record<string, unknown>; /** Set when the model produced unparsable arguments. */ inputError?: string };
export type ToolResult = { id: string; name: string; content: string; isError?: boolean };

export type Msg =
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      text: string;
      toolCalls: ToolCall[];
      /** Provider payload (thinking blocks, signatures...) replayed verbatim, but only to the alias that wrote it. */
      native?: { alias: string; data: unknown };
    }
  | { role: 'tool'; results: ToolResult[] };

export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };

export type ToolDef = { name: string; description: string; schema: Record<string, unknown> };

export type CompletionRequest = {
  system: string;
  messages: Msg[];
  tools: ToolDef[];
  signal: AbortSignal;
  onText: (delta: string) => void;
};

export type Completion = {
  text: string;
  toolCalls: ToolCall[];
  native?: unknown;
  usage: Usage;
  /** Human-readable warning when the model stopped abnormally. */
  warning?: string;
};
