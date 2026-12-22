import { Box, Static, Text, useApp, useInput, usePaste, useWindowSize } from 'ink';
import chalk from 'chalk';
import os from 'node:os';
import path from 'node:path';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Agent, AskAnswer, AskRequest, Host, Ledger } from '../agent.js';
import { VERSION, defaultAlias, updateConfig, type Config } from '../config.js';
import type { Hooks } from '../hooks.js';
import type { McpHub } from '../mcp.js';
import type { Mode, Permissions } from '../permissions.js';
import type { SessionStore } from '../session.js';
import { findSkill, renderSkill, type AgentDef, type Skill } from '../skills.js';
import type { ToolCall, ToolResult } from '../types.js';
import { backspace, edit, empty, insert, type Editor } from './editor.js';
import { renderMarkdown, sanitize } from './markdown.js';
import { color, gradient, meter, MODE_STYLE, paint } from './theme.js';

type Item = { id: number; kind: 'banner' | 'user' | 'assistant' | 'tool' | 'notice' | 'error'; text: string; depth?: number; tag?: string };
type NewItem = Omit<Item, 'id'>;
type Pending = { id: number; req: AskRequest; resolve: (a: AskAnswer) => void };
type Running = { key: ToolCall; depth: number };

/** Lets the agent, created before React mounts, talk to the mounted screen. */
export class UiHost implements Host {
  target?: Host;
  onText(d: string, depth: number) { this.target?.onText(d, depth); }
  onAssistant(t: string, depth: number, alias: string) { this.target?.onAssistant(t, depth, alias); }
  onToolStart(c: ToolCall, depth: number) { this.target?.onToolStart(c, depth); }
  onToolEnd(c: ToolCall, r: ToolResult, depth: number) { this.target?.onToolEnd(c, r, depth); }
  onNotice(t: string) { this.target?.onNotice(t); }
  ask(r: AskRequest, s: AbortSignal) { return this.target ? this.target.ask(r, s) : Promise.resolve({ allow: false }); }
}

export type AppProps = {
  config: Config;
  agent: Agent;
  host: UiHost;
  skills: Skill[];
  agents?: AgentDef[];
  hooks?: Hooks;
  mcp: McpHub;
  permissions: Permissions;
  ledger: Ledger;
  session: SessionStore;
  alias: string;
  cwd: string;
  resumed: number;
  initialPrompt?: string;
};

const COMMANDS: [string, string][] = [
  ['model', 'switch model (/model name for a quick switch)'],
  ['skills', 'list skills'],
  ['mcp', 'MCP server status'],
  ['agents', 'list agents from plugins'],
  ['hooks', 'list hooks from plugins'],
  ['cost', 'tokens and cost per model'],
  ['compact', 'summarize the conversation to free up context'],
  ['clear', 'start a new conversation'],
  ['help', 'commands and shortcuts'],
  ['exit', 'quit'],
];
const MODES: Mode[] = ['default', 'acceptEdits', 'plan'];
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** A thick rule on the left edge: the one frame used for input and dialogs. */
const BAR = { borderStyle: 'bold', borderTop: false, borderRight: false, borderBottom: false, paddingLeft: 1 } as const;

const oneLine = (s: string, max = 100) => {
  const flat = sanitize(s).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const kilo = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
const usd = (n: number) => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const toolLabel = (name: string) => name.replace(/^mcp__(.+?)__/, '$1 › ');

export function describeCall(name: string, input: Record<string, unknown>): string {
  if (name === 'Agent') return `${chalk.bold('Agent')} ${input.model ? `${paint.cyan(`@${oneLine(String(input.model))}`)} ` : ''}${oneLine(String(input.description ?? ''))}`;
  const main = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.skill ?? (Object.keys(input).length ? JSON.stringify(input) : '');
  return `${chalk.bold(toolLabel(name))} ${oneLine(String(main))}`;
}

/** `note` sits on the tool's own line; `body` goes underneath. */
function resultPreview(call: ToolCall, r: ToolResult): { note?: string; body?: string } {
  const lines = sanitize(r.content).trimEnd().split('\n');
  const i = call.input as Record<string, any>;
  if (!r.isError) {
    if (r.name === 'Read') return { note: plural(lines.length, 'line') };
    if (r.name === 'Skill') return { note: 'loaded' };
    if (r.name === 'Grep' || r.name === 'Glob') return { note: /^No (matches|files)/.test(lines[0]) ? 'no results' : plural(lines.length, 'result') };
    if (r.name === 'Write') return { note: paint.green(`+${String(i.content).split('\n').length}`) };
    if (r.name === 'Edit') {
      const [from, to] = [String(i.old_string), String(i.new_string)];
      return {
        note: `${paint.green(`+${to ? to.split('\n').length : 0}`)} ${paint.red(`-${from.split('\n').length}`)}`,
        body: [diffLines('-', from, 6), to && diffLines('+', to, 6)].filter(Boolean).join('\n'),
      };
    }
  }
  const shown = lines.slice(0, 5).map((l) => (l.length > 160 ? `${l.slice(0, 160)}…` : l));
  const more = lines.length > 5 ? `\n… ${plural(lines.length - 5, 'more line')}` : '';
  return { body: (r.isError ? paint.red : chalk.dim)(shown.join('\n') + more) };
}

function diffLines(prefix: '+' | '-', text: string, max: number): string {
  const lines = sanitize(text).split('\n');
  const tone = prefix === '+' ? paint.green : paint.red;
  return lines.slice(0, max).map((l) => tone(`${prefix} ${l}`)).join('\n') + (lines.length > max ? chalk.dim(`\n  … ${plural(lines.length - max, 'more line')}`) : '');
}

function askPreview(req: AskRequest): string {
  const i = req.input as Record<string, any>;
  if (req.tool === 'Bash') return sanitize(String(i.command));
  if (req.tool === 'Edit') {
    return `${sanitize(String(i.file_path))}${i.replace_all ? ' (every match)' : ''}\n${diffLines('-', String(i.old_string), 12)}\n${diffLines('+', String(i.new_string), 12)}`;
  }
  if (req.tool === 'Write') return `${sanitize(String(i.file_path))}\n${diffLines('+', String(i.content), 16)}`;
  if (req.tool === 'Agent') return `Delegate to ${i.model}: ${oneLine(String(i.prompt), 400)}`;
  const main = i.url ?? i.file_path ?? i.path;
  if (main && !req.tool.startsWith('mcp__')) return sanitize(String(main));
  const json = sanitize(JSON.stringify(i, null, 2));
  return json.length > 1500 ? `${json.slice(0, 1500)}…` : json;
}

function Row({ item }: { item: Item }) {
  const indent = (item.depth ?? 0) * 2;
  switch (item.kind) {
    case 'banner':
      return (
        <Box marginTop={1} marginLeft={2}>
          <Text>{item.text}</Text>
        </Box>
      );
    case 'user':
      return (
        <Box {...BAR} borderColor={color.muted} marginTop={1}>
          <Text bold>{item.text}</Text>
          {item.tag && <Text color={color.cyan}>{`  @${item.tag}`}</Text>}
        </Box>
      );
    case 'assistant':
      return (
        <Box marginTop={1} marginLeft={indent + 2}>
          <Text>{renderMarkdown(sanitize(item.text))}</Text>
        </Box>
      );
    case 'tool':
    case 'notice':
    case 'error':
      return (
        <Box marginTop={1} marginLeft={indent + 2}>
          <Text>{item.text}</Text>
        </Box>
      );
  }
}

function Working({ startedAt, received, label }: { startedAt: number; received: () => number; label: string }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setFrame((f) => f + 1), 90);
    return () => clearInterval(t);
  }, []);
  const tokens = Math.round(received() / 3.5);
  return (
    <Box marginTop={1} marginLeft={2}>
      <Text>{`${paint.accent(SPINNER[frame % SPINNER.length])} ${gradient(label, -frame / 24)}  `}</Text>
      <Text dimColor>{`${Math.round((Date.now() - startedAt) / 1000)}s${tokens ? `  ↓ ${kilo(tokens)} tokens` : ''}  esc to stop`}</Text>
    </Box>
  );
}

type Option<T> = { label: string; hint?: string; value: T };

function Select<T>({ options, initial = 0, onSelect, onCancel, max = 12 }: {
  options: Option<T>[]; initial?: number; onSelect: (v: T) => void; onCancel: () => void; max?: number;
}) {
  const [index, setIndex] = useState(initial);
  const ref = useRef(initial);
  const move = (d: number) => setIndex((ref.current = (ref.current + d + options.length) % options.length));
  useInput((input, key) => {
    if (key.upArrow || (key.ctrl && input === 'p')) move(-1);
    else if (key.downArrow || (key.ctrl && input === 'n')) move(1);
    else if (key.return) onSelect(options[ref.current].value);
    else if (key.escape || (key.ctrl && input === 'c')) onCancel();
    else if (/^[1-9]$/.test(input) && options[Number(input) - 1]) onSelect(options[Number(input) - 1].value);
  });
  const from = Math.min(Math.max(index - Math.floor(max / 2), 0), Math.max(options.length - max, 0));
  return (
    <Box flexDirection="column">
      {options.slice(from, from + max).map((o, k) => {
        const on = from + k === index;
        return (
          <Text key={from + k} wrap="truncate-end" color={on ? color.accent : undefined} bold={on}>
            {`${on ? '›' : ' '} ${from + k + 1}  ${o.label}`}
            {o.hint && <Text color={color.muted} bold={false}>{`  ${o.hint}`}</Text>}
          </Text>
        );
      })}
    </Box>
  );
}

function AskDialog({ pending, onFeedback }: { pending: Pending; onFeedback: () => void }) {
  const { req, resolve } = pending;
  const options: Option<'yes' | 'always' | 'no'>[] = [
    { label: 'Allow once', value: 'yes' },
    ...(req.remember ? [{ label: `Allow for this session: ${oneLine(req.remember.label, 60)}`, value: 'always' as const }] : []),
    { label: 'Decline and say what to do instead', hint: 'esc', value: 'no' },
  ];
  const { rows } = useWindowSize();
  const preview = askPreview(req).split('\n');
  const room = Math.max(rows - 14, 4);
  return (
    <Box flexDirection="column" {...BAR} borderColor={color.amber} marginTop={1}>
      <Text>
        <Text bold color={color.amber}>Permission needed</Text>
        {`  ${req.depth ? 'sub-agent · ' : ''}${toolLabel(req.tool)}`}
      </Text>
      <Box marginY={1}>
        <Text>{preview.slice(0, room).join('\n') + (preview.length > room ? paint.amber(`\n… ${plural(preview.length - room, 'line')} not shown`) : '')}</Text>
      </Box>
      <Select
        options={options}
        onSelect={(v) => (v === 'no' ? onFeedback() : resolve({ allow: true, always: v === 'always' }))}
        onCancel={onFeedback}
      />
    </Box>
  );
}

function Prompt({ active, history, suggest, onSubmit, onEscape, onCycleMode, onExit, placeholder, accent, status }: {
  active: boolean;
  history: string[];
  suggest: (text: string) => { insert: string; label: string; hint: string }[];
  onSubmit: (text: string) => void;
  onEscape: () => void;
  onCycleMode: () => void;
  onExit: () => void;
  placeholder: string;
  accent: string;
  status: string;
}) {
  // Several key events can arrive in one tick (IMEs send backspaces plus the new letter), so the ref is the source of truth.
  const ref = useRef<Editor>(empty);
  const [, redraw] = useState(0);
  const [pick, setPick] = useState(0);
  const pickRef = useRef(0);
  const at = useRef(history.length);
  const draft = useRef('');
  const hidden = useRef(false);
  const set = (e: Editor) => {
    if (e.text !== ref.current.text) {
      setPick((pickRef.current = 0));
      hidden.current = false;
    }
    ref.current = e;
    redraw((n) => n + 1);
  };
  const submit = () => {
    const text = ref.current.text;
    if (!text.trim()) return;
    set(empty);
    at.current = history.length + 1;
    onSubmit(text.trim());
  };
  const recall = (d: number) => {
    const to = Math.min(Math.max(at.current + d, 0), history.length);
    if (to === at.current) return;
    if (at.current >= history.length) draft.current = ref.current.text;
    at.current = to;
    const text = to === history.length ? draft.current : history[to];
    set({ text, cursor: text.length });
    hidden.current = true;
  };
  const list = () => (hidden.current ? [] : suggest(ref.current.text));

  usePaste((text) => set(insert(ref.current, text)), { isActive: active });
  useInput(
    (input, key) => {
      const e = ref.current;
      const items = list();
      if (key.return) {
        if (key.meta || key.shift) return set(insert(e, '\n'));
        if (e.text[e.cursor - 1] === '\\') return set(insert(backspace(e), '\n'));
        const chosen = items[pickRef.current];
        if (chosen && chosen.insert.trim() !== e.text.trim()) {
          set({ text: chosen.insert, cursor: chosen.insert.length });
          // A command is complete on its own; "@model " still needs a question.
          if (chosen.insert.startsWith('@')) return;
        }
        return submit();
      }
      if (key.tab && key.shift) return onCycleMode();
      if (key.tab) {
        const chosen = items[pickRef.current];
        if (chosen) set({ text: `${chosen.insert.trimEnd()} `, cursor: chosen.insert.trimEnd().length + 1 });
        return;
      }
      if (key.escape) {
        if (items.length) {
          hidden.current = true;
          return redraw((n) => n + 1);
        }
        return onEscape();
      }
      if (key.ctrl && input === 'c') return e.text ? set(empty) : onExit();
      if (key.ctrl && input === 'd') return e.text ? undefined : onExit();
      if (key.backspace || key.delete) return set(key.meta ? edit(e, 'killWord') : backspace(e));
      if (key.upArrow || key.downArrow) {
        const d = key.upArrow ? -1 : 1;
        if (items.length) return setPick((pickRef.current = (pickRef.current + d + items.length) % items.length));
        const moved = edit(e, key.upArrow ? 'up' : 'down');
        return moved === e ? recall(d) : set(moved);
      }
      if (key.leftArrow) return set(edit(e, key.meta || key.ctrl ? 'wordLeft' : 'left'));
      if (key.rightArrow) return set(edit(e, key.meta || key.ctrl ? 'wordRight' : 'right'));
      if (key.home) return set(edit(e, 'home'));
      if (key.end) return set(edit(e, 'end'));
      if (key.ctrl) {
        const action = ({ a: 'home', e: 'end', w: 'killWord', u: 'killStart', k: 'killEnd', b: 'left', f: 'right' } as const)[input];
        if (action) return set(edit(e, action));
        if (input === 'j') return set(insert(e, '\n'));
        return;
      }
      if (key.meta || key.pageUp || key.pageDown || !input) return;
      // Terminals without bracketed paste, and fast typing, deliver "text\r" as one chunk.
      const m = /^([^\r\n]*)\r$/.exec(input);
      if (m) {
        set(insert(e, m[1]));
        return submit();
      }
      set(insert(e, input));
    },
    { isActive: active },
  );

  const { text, cursor } = ref.current;
  const items = list();
  const under = text.slice(cursor, cursor + 1) === '\n' || cursor >= text.length ? ' ' : [...text.slice(cursor)][0];
  const rest = under === ' ' && text[cursor] !== ' ' ? text.slice(cursor) : text.slice(cursor + under.length);
  const from = Math.max(0, pick - 7);
  const labelWidth = Math.max(20, ...items.slice(from, from + 8).map((s) => s.label.length));
  return (
    <Box flexDirection="column">
      <Box {...BAR} borderColor={accent} flexDirection="column">
        {text ? (
          <Text>{text.slice(0, cursor) + chalk.inverse(under) + rest}</Text>
        ) : (
          <Text>{chalk.inverse(placeholder[0]) + chalk.dim(placeholder.slice(1))}</Text>
        )}
        <Box marginTop={1}><Text wrap="truncate-end">{status}</Text></Box>
      </Box>
      {items.slice(from, from + 8).map((s, k) => (
        <Text key={s.label} wrap="truncate-end" color={from + k === pick ? color.accent : undefined} bold={from + k === pick}>
          {`${from + k === pick ? '›' : ' '} ${s.label.padEnd(labelWidth)}  `}
          <Text color={color.muted} bold={false}>{s.hint}</Text>
        </Text>
      ))}
    </Box>
  );
}

export function App(props: AppProps) {
  const { config, agent, host, skills, mcp, permissions, ledger, session, cwd } = props;
  const { exit } = useApp();
  const { rows, columns } = useWindowSize();
  const nextId = useRef(1);
  const [items, setItems] = useState<Item[]>(() => [
    {
      id: 0,
      kind: 'banner',
      text:
        `${chalk.bold(gradient('◆ openw'))}  ${chalk.dim(VERSION)}\n\n` +
        [
          ['model', `${props.alias}  ${chalk.dim(config.models[props.alias]?.model ?? '')}`],
          ['path', cwd.startsWith(os.homedir() + path.sep) ? `~${cwd.slice(os.homedir().length)}` : cwd],
          ['tools', [plural(skills.length, 'skill'), plural(mcp.status.filter((s) => s.state === 'connected').length, 'MCP server')].join(chalk.dim('  ·  '))],
        ].map(([k, v]) => `${chalk.dim(k.padEnd(8))}${v}`).join('\n'),
    },
    ...mcp.status.filter((s) => s.state === 'failed' && !s.fromPlugin).map((s): Item => ({ id: nextId.current++, kind: 'notice', text: paint.amber(`MCP "${s.name}" failed to connect: ${sanitize(s.error ?? '')}`) })),
    ...(props.hooks?.skipped ?? []).map((s): Item => ({ id: nextId.current++, kind: 'notice', text: paint.amber(`Not running a plugin hook. ${sanitize(s)}`) })),
    ...(props.resumed ? [{ id: nextId.current++, kind: 'notice' as const, text: chalk.dim(`Resumed the last session (${plural(props.resumed, 'message')}).`) }] : []),
  ]);
  const add = (i: NewItem) => setItems((all) => [...all, { ...i, id: nextId.current++ }]);
  const [alias, setAliasState] = useState(props.alias);
  const aliasRef = useRef(props.alias);
  const setAlias = (a: string) => setAliasState((aliasRef.current = a));
  const [mode, setMode] = useState<Mode>(permissions.mode);
  const [streaming, setStreaming] = useState('');
  const streamRef = useRef('');
  const flushTimer = useRef<NodeJS.Timeout>(undefined);
  const received = useRef(0);
  const [running, setRunning] = useState<Running[]>([]);
  const [asks, setAsks] = useState<Pending[]>([]);
  const [feedbackFor, setFeedbackFor] = useState<Pending>();
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState<{ since: number; label: string }>();
  const abort = useRef<AbortController>(undefined);
  const queue = useRef<string[]>([]);
  const [queued, setQueued] = useState<string[]>([]);
  const [inputHistory, setInputHistory] = useState<string[]>([]);
  const lastExit = useRef(0);
  const [exitHint, setExitHint] = useState(false);

  useMemo(() => {
    host.target = {
      onText(delta, depth) {
        received.current += delta.length;
        if (depth) return;
        streamRef.current += delta;
        // Redraw at most ~15 times a second however fast tokens arrive.
        flushTimer.current ??= setTimeout(() => {
          flushTimer.current = undefined;
          setStreaming(streamRef.current);
        }, 66);
      },
      onAssistant(text, depth) {
        if (!depth) {
          clearTimeout(flushTimer.current);
          flushTimer.current = undefined;
          streamRef.current = '';
          setStreaming('');
        }
        if (text.trim() && !depth) add({ kind: 'assistant', text, depth });
      },
      onToolStart(call, depth) {
        setRunning((r) => [...r, { key: call, depth }]);
      },
      onToolEnd(call, result, depth) {
        setRunning((r) => r.filter((x) => x.key !== call));
        const mark = result.isError ? paint.red('✗') : paint.green('✓');
        const { note, body } = resultPreview(call, result);
        add({
          kind: 'tool',
          depth,
          text: `${mark} ${describeCall(call.name, call.input)}${note ? chalk.dim('  · ') + note : ''}${body ? `\n${body.split('\n').map((l) => `  ${l}`).join('\n')}` : ''}`,
        });
      },
      onNotice: (text) => add({ kind: 'notice', text: paint.amber(sanitize(text)) }),
      ask(req, signal) {
        return new Promise<AskAnswer>((done) => {
          const resolve = (a: AskAnswer) => {
            setAsks((l) => l.filter((x) => x !== pending));
            setFeedbackFor((f) => (f === pending ? undefined : f));
            done(a);
          };
          const pending: Pending = { id: nextId.current++, req, resolve };
          setAsks((l) => [...l, pending]);
          signal.addEventListener('abort', () => resolve({ allow: false }), { once: true });
        });
      },
    };
  }, []);

  const work = async (label: string, job: (signal: AbortSignal) => Promise<unknown>) => {
    const controller = (abort.current = new AbortController());
    received.current = 0;
    setBusy({ since: Date.now(), label });
    try {
      await job(controller.signal);
    } catch (e: any) {
      if (controller.signal.aborted) add({ kind: 'notice', text: chalk.dim('Stopped. What next?') });
      else add({ kind: 'error', text: paint.red(`✗ ${sanitize(String(e?.message ?? e))}`) });
    } finally {
      clearTimeout(flushTimer.current);
      flushTimer.current = undefined;
      streamRef.current = '';
      setStreaming('');
      setRunning([]);
      setBusy(undefined);
      abort.current = undefined;
      try {
        session.save(agent.state, aliasRef.current);
      } catch (e: any) {
        add({ kind: 'error', text: paint.red(`Could not save the session: ${e.message}`) });
      }
    }
    // Slash commands finish at once, so keep going until a queued line starts real work.
    while (queue.current.length && !abort.current) handle(queue.current.shift()!);
    setQueued([...queue.current]);
  };

  const ask = (shown: string, prompt: string, model: string) => {
    add({ kind: 'user', text: shown, tag: model !== aliasRef.current ? model : undefined });
    void work('Working', async (signal) => {
      const began = Date.now();
      const before = ledger.cost;
      await agent.turn(prompt, model, signal);
      const spent = ledger.cost - before;
      add({ kind: 'notice', text: chalk.dim([model, `${((Date.now() - began) / 1000).toFixed(1)}s`, ...(spent ? [usd(spent)] : [])].join(' · ')) });
    });
  };

  const chooseModel = (a: string) => {
    if (!config.models[a]) return add({ kind: 'error', text: paint.red(`No model named "${a}". Available: ${Object.keys(config.models).join(', ')}`) });
    setAlias(a);
    add({ kind: 'notice', text: chalk.dim(`Now using ${a} (${config.models[a].model})`) });
  };

  const command = (text: string): void => {
    const [, name, rest = ''] = /^\/(\S*)\s*([\s\S]*)$/.exec(text)!;
    const info = (t: string) => add({ kind: 'notice', text: t });
    switch (name) {
      case 'exit':
      case 'quit':
        return exit();
      case 'clear':
        agent.reset();
        session.startNew();
        return info(chalk.dim('New conversation.'));
      case 'model':
        return rest ? chooseModel(rest.trim()) : setPicking(true);
      case 'compact':
        return void work('Summarizing', async (signal) => {
          await agent.compact(aliasRef.current, signal);
          info(chalk.dim('Conversation summarized.'));
        });
      case 'cost': {
        const lines = [...ledger.rows].map(([a, r]) => {
          const cost = r.subscription ? 'subscription' : r.priced ? usd(r.cost) : 'no price set';
          return `  ${a.padEnd(18)} ${cost.padEnd(18)} in ${kilo(r.usage.input + r.usage.cacheWrite)} · cached ${kilo(r.usage.cacheRead)} · out ${kilo(r.usage.output)}`;
        });
        return info(lines.length ? `${lines.join('\n')}\n  ${chalk.bold(`Estimated total: ${usd(ledger.cost)}`)}` : chalk.dim('No model calls yet.'));
      }
      case 'skills':
        return info(
          skills.length
            ? skills.map((s) => `  /${s.name.padEnd(22)}  ${chalk.dim(`${skillModel(s) ? `[${skillModel(s)}] ` : ''}${oneLine(s.description, Math.max(columns - Math.max(s.name.length, 22) - 12, 20))}`)}`).join('\n')
            : chalk.dim('No skills yet. Add one at ~/.claude/skills/<name>/SKILL.md or .openw/skills/<name>/SKILL.md'),
        );
      case 'mcp': {
        const nameWidth = Math.max(...mcp.status.map((s) => s.name.length), 12);
        const rank = (s: (typeof mcp.status)[number]) => ['connected', 'login', 'failed', 'disabled'].indexOf(s.state);
        return info(
          mcp.status.length
            ? [...mcp.status].sort((a, b) => rank(a) - rank(b)).map((s) => `  ${s.state === 'connected' ? paint.green('✓') : s.state === 'failed' ? paint.red('✗') : '○'} ${s.name.padEnd(nameWidth)}  ${chalk.dim(sanitize(s.error ?? (s.state === 'disabled' ? 'disabled' : s.state === 'login' ? `openw login ${s.name}` : plural(s.tools, 'tool'))))}`).join('\n')
            : chalk.dim('No MCP servers yet. Add "mcpServers" to ~/.openw/config.json or a .mcp.json in the project.'),
        );
      }
      case 'agents': {
        const list = props.agents ?? [];
        return info(
          list.length
            ? list.map((a) => `  ${a.name.padEnd(22)}  ${chalk.dim(`${config.agentModels?.[a.name] ? `[${config.agentModels[a.name]}] ` : ''}${oneLine(a.description, Math.max(columns - Math.max(a.name.length, 22) - 12, 20))}`)}`).join('\n')
            : chalk.dim('No agents. They come from enabled Claude Code plugins.'),
        );
      }
      case 'hooks': {
        const list = props.hooks?.hooks ?? [];
        return info(
          list.length
            ? list.map((h) => `  ${h.event.padEnd(18)} ${sanitize(h.matcher || '*').padEnd(14)} ${h.plugin.name}  ${chalk.dim(oneLine([h.command, ...(h.args ?? [])].join(' '), Math.max(columns - h.plugin.name.length - 42, 20)))}`).join('\n')
            : chalk.dim('No hooks. They come from enabled Claude Code plugins.'),
        );
      }
      case 'help':
        return info(
          [
            ...COMMANDS.map(([c, d]) => `  /${c.padEnd(12)} ${chalk.dim(d)}`),
            `  /${'<skill>'.padEnd(12)} ${chalk.dim('run a skill')}`,
            `  @${'<model>'.padEnd(12)} ${chalk.dim('use another model for one message, e.g. @cheap summarize the README')}`,
            '',
            chalk.dim('  shift+tab permission mode · esc stop · ↑↓ history · alt+enter or \\ + enter new line'),
            chalk.dim('  Add a model: run `openw add` in your shell'),
          ].join('\n'),
        );
    }
    const skill = findSkill(skills, name);
    if (!skill) return add({ kind: 'error', text: paint.red(`No command or skill named "/${name}". Try /help.`) });
    let body: string;
    try {
      body = renderSkill(skill, rest.trim());
    } catch (e: any) {
      return add({ kind: 'error', text: paint.red(e.message) });
    }
    ask(text, `The user invoked the skill "${skill.name}". Follow these instructions:\n\n${body}`, skillModel(skill) ?? aliasRef.current);
  };

  const skillModel = (s: Skill): string | undefined => {
    const wanted = config.skillModels[s.name] ?? s.model;
    return wanted && config.models[wanted] ? wanted : undefined;
  };

  const handle = (text: string): void => {
    const known = /^\/(\S*)/.exec(text);
    // "/usr/bin is missing" is a sentence, not a command.
    if (known && !known[1].includes('/')) return command(text);
    const at = /^@(\S+)(?:\s+([\s\S]+))?$/.exec(text);
    if (at && config.models[at[1]]) return at[2] ? ask(at[2], at[2], at[1]) : chooseModel(at[1]);
    ask(text, text, aliasRef.current);
  };

  const submit = (text: string) => {
    setInputHistory((h) => (h.at(-1) === text ? h : [...h, text]));
    if (abort.current) {
      if (/^\/(exit|quit)$/.test(text)) return exit();
      queue.current.push(text);
      return setQueued([...queue.current]);
    }
    handle(text);
  };

  useEffect(() => {
    if (props.initialPrompt) handle(props.initialPrompt);
    return () => abort.current?.abort();
  }, []);

  const stop = () => {
    queue.current = [];
    setQueued([]);
    abort.current?.abort();
  };
  const tryExit = () => {
    if (abort.current) return stop();
    if (Date.now() - lastExit.current < 2000) return exit();
    lastExit.current = Date.now();
    setExitHint(true);
    setTimeout(() => setExitHint(false), 2000);
  };
  const cycleMode = () => {
    const next = MODES[(MODES.indexOf(permissions.mode) + 1) % MODES.length];
    permissions.mode = next;
    setMode(next);
  };
  const suggest = (text: string) => {
    const m = /^([/@])(\S*)$/.exec(text);
    if (!m) return [];
    const q = m[2].toLowerCase();
    const all =
      m[1] === '@'
        ? Object.entries(config.models).map(([a, c]) => ({ insert: `@${a} `, label: `@${a}`, hint: c.description ?? c.model }))
        : [
            ...COMMANDS.map(([c, d]) => ({ insert: `/${c}`, label: `/${c}`, hint: d })),
            ...skills.map((s) => ({ insert: `/${s.name}`, label: `/${s.name}`, hint: s.description })),
          ];
    return all.filter((s) => {
      const label = s.label.slice(1).toLowerCase();
      // "/chase" should also find "/plugin:chase".
      return label.startsWith(q) || label.split(':').at(-1)!.startsWith(q);
    });
  };

  // Esc must also work while a tool runs and the prompt is inactive.
  const dialog = !feedbackFor && asks[0];
  const context = agent.contextTokens(alias);
  const window = config.models[alias]?.contextWindow ?? 128_000;
  const ratio = Math.min(context / window, 1);
  const isCli = config.providers[config.models[alias]?.provider]?.type === 'claude-cli';
  const tailRows = Math.max(rows - 14, 4);
  const tail = useMemo(() => {
    if (!streaming.trim()) return '';
    // Only the end is redrawn: output taller than the screen makes terminals flicker.
    const width = Math.max(columns - 4, 20);
    const lines = sanitize(streaming).trimStart().split('\n');
    let used = 0;
    let from = lines.length;
    while (from > 0) {
      used += Math.max(1, Math.ceil(lines[from - 1].length / width));
      if (used > tailRows && from < lines.length) break;
      from--;
    }
    return lines.slice(from).join('\n').slice(-tailRows * width);
  }, [streaming, columns, tailRows]);

  return (
    <Box flexDirection="column">
      <Static items={items}>{(item) => <Row key={item.id} item={item} />}</Static>
      {tail && (
        <Box marginTop={1} marginLeft={2}>
          <Text>{tail}</Text>
        </Box>
      )}
      {running.slice(-6).map((r, i) => (
        <Box key={i} marginLeft={r.depth * 2 + 2} marginTop={i ? 0 : 1}>
          <Text wrap="truncate-end"><Text color={color.accent}>◌ </Text>{describeCall(r.key.name, r.key.input)}</Text>
        </Box>
      ))}
      {busy && !dialog && <Working startedAt={busy.since} received={() => received.current} label={busy.label} />}
      {queued.map((q, i) => <Text key={i} dimColor>{`  queued  ${oneLine(q)}`}</Text>)}
      {dialog ? (
        <AskDialog key={dialog.id} pending={dialog} onFeedback={() => setFeedbackFor(dialog)} />
      ) : picking ? (
        <Box flexDirection="column" {...BAR} borderColor={color.accent} marginTop={1}>
          <Text bold color={color.accent}>Switch model</Text>
          <Box marginY={1}>
            <Select
              options={Object.entries(config.models).map(([a, m]) => ({
                label: a.padEnd(16),
                hint: `${m.model}${m.price ? ` · $${m.price.input}/$${m.price.output}` : ''}${m.description ? ` · ${m.description}` : ''}`,
                value: a,
              }))}
              initial={Math.max(Object.keys(config.models).indexOf(alias), 0)}
              onSelect={(a) => {
                setPicking(false);
                chooseModel(a);
                if (defaultAlias(config) !== a) {
                  config.defaultModel = a;
                  updateConfig((c) => (c.defaultModel = a));
                }
              }}
              onCancel={() => setPicking(false)}
            />
          </Box>
          <Text dimColor>enter select and make default · esc cancel</Text>
        </Box>
      ) : (
        <Box marginTop={1} flexDirection="column">
          <Prompt
            key={feedbackFor ? 'feedback' : 'main'}
            active
            history={feedbackFor ? [] : inputHistory}
            suggest={feedbackFor ? () => [] : suggest}
            onSubmit={feedbackFor ? (t) => feedbackFor.resolve({ allow: false, feedback: t }) : submit}
            onEscape={() => (feedbackFor || abort.current ? stop() : undefined)}
            onCycleMode={cycleMode}
            onExit={tryExit}
            accent={feedbackFor ? color.amber : MODE_STYLE[mode].color}
            status={`${chalk.hex(MODE_STYLE[mode].color).bold(MODE_STYLE[mode].label)}  ${alias}  ${chalk.dim(config.models[alias]?.model ?? '')}`}
            placeholder={feedbackFor ? 'What should it do instead?' : 'Ask anything…'}
          />
          <Box justifyContent="space-between" marginTop={1} paddingLeft={2}>
            <Text dimColor wrap="truncate-end">
              {exitHint ? 'Press ctrl+c again to quit' : feedbackFor ? 'enter send · esc stop' : '/ commands   @ model   shift+tab mode'}
            </Text>
            <Text wrap="truncate-end">
              {isCli ? chalk.dim('subscription') : `${meter(ratio)} ${chalk.dim(`${Math.round(ratio * 100)}%`)}`}
              {chalk.dim(`   ${usd(ledger.cost)}`)}
            </Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
