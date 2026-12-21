import { Box, Static, Text, useApp, useInput, usePaste, useWindowSize } from 'ink';
import chalk from 'chalk';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Agent, AskAnswer, AskRequest, Host, Ledger } from '../agent.js';
import { defaultAlias, updateConfig, type Config } from '../config.js';
import type { McpHub } from '../mcp.js';
import type { Mode, Permissions } from '../permissions.js';
import type { SessionStore } from '../session.js';
import { renderSkill, type Skill } from '../skills.js';
import type { ToolCall, ToolResult } from '../types.js';
import { backspace, edit, empty, insert, type Editor } from './editor.js';
import { renderMarkdown, sanitize } from './markdown.js';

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
  mcp: McpHub;
  permissions: Permissions;
  ledger: Ledger;
  session: SessionStore;
  alias: string;
  cwd: string;
  resumed: number;
  initialPrompt?: string;
};

const ACCENT = '#d97757';
const COMMANDS: [string, string][] = [
  ['model', 'chọn model (/model tên để đổi nhanh)'],
  ['skills', 'liệt kê skill'],
  ['mcp', 'trạng thái MCP server'],
  ['cost', 'token và chi phí theo từng model'],
  ['compact', 'tóm tắt hội thoại để giải phóng ngữ cảnh'],
  ['clear', 'bắt đầu hội thoại mới'],
  ['help', 'phím tắt và cách dùng'],
  ['exit', 'thoát'],
];
const MODES: Mode[] = ['default', 'acceptEdits', 'plan'];
const MODE_LABEL: Record<Mode, string> = {
  default: 'hỏi trước khi sửa/chạy',
  acceptEdits: 'tự nhận sửa file',
  plan: 'chỉ đọc, lập kế hoạch',
  yolo: 'KHÔNG HỎI QUYỀN',
};
const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽'];

const oneLine = (s: string, max = 100) => {
  const flat = sanitize(s).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const kilo = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
const usd = (n: number) => `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;

export function describeCall(name: string, input: Record<string, unknown>): string {
  if (name === 'Agent') return `Agent(${oneLine(`${input.model ? `${input.model}: ` : ''}${input.description ?? ''}`)})`;
  const main = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.skill ?? (Object.keys(input).length ? JSON.stringify(input) : '');
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return `${m ? `${m[1]}:${m[2]}` : name}(${oneLine(String(main))})`;
}

function resultPreview(r: ToolResult): string {
  const lines = sanitize(r.content).trimEnd().split('\n');
  if (!r.isError) {
    if (r.name === 'Read') return `${lines.length} dòng`;
    if (r.name === 'Skill') return 'đã nạp skill';
    if (r.name === 'Grep' || r.name === 'Glob') return /^No (matches|files)/.test(lines[0]) ? 'không có kết quả' : `${lines.length} kết quả`;
  }
  const shown = lines.slice(0, 4).map((l) => (l.length > 160 ? `${l.slice(0, 160)}…` : l));
  return shown.join('\n') + (lines.length > 4 ? `\n… +${lines.length - 4} dòng` : '');
}

function diffLines(prefix: '+' | '-', text: string, max: number): string {
  const lines = sanitize(text).split('\n');
  const paint = prefix === '+' ? chalk.green : chalk.red;
  return lines.slice(0, max).map((l) => paint(`${prefix} ${l}`)).join('\n') + (lines.length > max ? chalk.dim(`\n  … +${lines.length - max} dòng`) : '');
}

function askPreview(req: AskRequest): string {
  const i = req.input as Record<string, any>;
  if (req.tool === 'Bash') return sanitize(String(i.command));
  if (req.tool === 'Edit') {
    return `${sanitize(String(i.file_path))}${i.replace_all ? ' (mọi chỗ khớp)' : ''}\n${diffLines('-', String(i.old_string), 12)}\n${diffLines('+', String(i.new_string), 12)}`;
  }
  if (req.tool === 'Write') return `${sanitize(String(i.file_path))}\n${diffLines('+', String(i.content), 16)}`;
  if (req.tool === 'Agent') return `Giao cho model ${i.model}: ${oneLine(String(i.prompt), 400)}`;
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
        <Box borderStyle="round" borderColor={ACCENT} paddingX={1} alignSelf="flex-start">
          <Text>{item.text}</Text>
        </Box>
      );
    case 'user':
      return (
        <Box marginTop={1}>
          <Text color="gray">{'> '}</Text>
          <Text>{item.text}</Text>
          {item.tag && <Text color={ACCENT}>{`  @${item.tag}`}</Text>}
        </Box>
      );
    case 'assistant':
      return (
        <Box marginTop={1} marginLeft={indent}>
          <Text color={ACCENT}>{'● '}</Text>
          <Box flexShrink={1}><Text>{renderMarkdown(sanitize(item.text))}</Text></Box>
        </Box>
      );
    case 'tool':
    case 'notice':
    case 'error':
      return (
        <Box marginTop={1} marginLeft={indent}>
          <Text>{item.text}</Text>
        </Box>
      );
  }
}

function Working({ startedAt, received, label }: { startedAt: number; received: () => number; label: string }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setFrame((f) => f + 1), 120);
    return () => clearInterval(t);
  }, []);
  const tokens = Math.round(received() / 3.5);
  return (
    <Box marginTop={1}>
      <Text color={ACCENT}>{`${SPINNER[frame % SPINNER.length]} ${label}… `}</Text>
      <Text dimColor>{`(${Math.round((Date.now() - startedAt) / 1000)}s${tokens ? ` · ↓ ~${kilo(tokens)} token` : ''} · esc để dừng)`}</Text>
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
          <Text key={from + k} wrap="truncate-end" color={on ? ACCENT : undefined}>
            {`${on ? '❯' : ' '} ${from + k + 1}. ${o.label}`}
            {o.hint && <Text dimColor>{`  ${o.hint}`}</Text>}
          </Text>
        );
      })}
    </Box>
  );
}

function AskDialog({ pending, onFeedback }: { pending: Pending; onFeedback: () => void }) {
  const { req, resolve } = pending;
  const options: Option<'yes' | 'always' | 'no'>[] = [
    { label: 'Đồng ý', value: 'yes' },
    ...(req.remember ? [{ label: `Đồng ý, không hỏi lại trong phiên này: ${oneLine(req.remember.label, 60)}`, value: 'always' as const }] : []),
    { label: 'Không, và nói cho model biết cần làm gì khác', hint: '(esc)', value: 'no' },
  ];
  const { rows } = useWindowSize();
  const preview = askPreview(req).split('\n');
  const room = Math.max(rows - 14, 4);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={ACCENT} paddingX={1} marginTop={1}>
      <Text bold>{`${req.depth ? 'Agent phụ muốn dùng ' : 'Cho phép '}${req.tool.replace(/^mcp__(.+?)__/, '$1:')}?`}</Text>
      <Box marginY={1} marginLeft={1}>
        <Text>{preview.slice(0, room).join('\n') + (preview.length > room ? chalk.yellow(`\n… còn ${preview.length - room} dòng chưa hiển thị`) : '')}</Text>
      </Box>
      <Select
        options={options}
        onSelect={(v) => (v === 'no' ? onFeedback() : resolve({ allow: true, always: v === 'always' }))}
        onCancel={onFeedback}
      />
    </Box>
  );
}

function Prompt({ active, history, suggest, onSubmit, onEscape, onCycleMode, onExit, placeholder }: {
  active: boolean;
  history: string[];
  suggest: (text: string) => { insert: string; label: string; hint: string }[];
  onSubmit: (text: string) => void;
  onEscape: () => void;
  onCycleMode: () => void;
  onExit: () => void;
  placeholder: string;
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
  return (
    <Box flexDirection="column">
      <Box borderStyle="round" borderColor="gray" paddingX={1}>
        <Text color={ACCENT}>{'> '}</Text>
        <Box flexGrow={1}>
          {text ? (
            <Text>{text.slice(0, cursor) + chalk.inverse(under) + rest}</Text>
          ) : (
            <Text>{chalk.inverse(' ') + chalk.dim(placeholder)}</Text>
          )}
        </Box>
      </Box>
      {items.slice(from, from + 8).map((s, k) => (
        <Text key={s.label} wrap="truncate-end" color={from + k === pick ? ACCENT : undefined}>
          {`  ${s.label.padEnd(24)}`}
          <Text dimColor>{s.hint}</Text>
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
        `${chalk.hex(ACCENT)('✻')} ${chalk.bold('openw')}\n\n` +
        chalk.dim(`${cwd}\n${Object.keys(config.models).length} model · ${skills.length} skill · ${mcp.status.filter((s) => s.state === 'connected').length} MCP\n/help để xem cách dùng`),
    },
    ...mcp.status.filter((s) => s.state === 'failed').map((s): Item => ({ id: nextId.current++, kind: 'notice', text: chalk.yellow(`MCP "${s.name}" không kết nối được: ${sanitize(s.error ?? '')}`) })),
    ...(props.resumed ? [{ id: nextId.current++, kind: 'notice' as const, text: chalk.dim(`Tiếp tục phiên trước (${props.resumed} tin nhắn).`) }] : []),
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
        const dot = result.isError ? chalk.red('●') : chalk.green('●');
        const body = resultPreview(result).split('\n').map((l, i) => (i ? '     ' : '  ⎿  ') + l).join('\n');
        add({ kind: 'tool', depth, text: `${dot} ${chalk.bold(describeCall(call.name, call.input))}\n${result.isError ? chalk.red(body) : chalk.dim(body)}` });
      },
      onNotice: (text) => add({ kind: 'notice', text: chalk.yellow(sanitize(text)) }),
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
      if (controller.signal.aborted) add({ kind: 'notice', text: chalk.dim('⎿ Đã dừng. Bạn muốn làm gì tiếp?') });
      else add({ kind: 'error', text: chalk.red(`✗ ${sanitize(String(e?.message ?? e))}`) });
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
        add({ kind: 'error', text: chalk.red(`Không lưu được phiên: ${e.message}`) });
      }
    }
    // Slash commands finish at once, so keep going until a queued line starts real work.
    while (queue.current.length && !abort.current) handle(queue.current.shift()!);
    setQueued([...queue.current]);
  };

  const ask = (shown: string, prompt: string, model: string) => {
    add({ kind: 'user', text: shown, tag: model !== aliasRef.current ? model : undefined });
    void work(model, (signal) => agent.turn(prompt, model, signal));
  };

  const chooseModel = (a: string) => {
    if (!config.models[a]) return add({ kind: 'error', text: chalk.red(`Không có model "${a}". Đang có: ${Object.keys(config.models).join(', ')}`) });
    setAlias(a);
    add({ kind: 'notice', text: chalk.dim(`⎿ Đang dùng ${a} (${config.models[a].model})`) });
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
        return info(chalk.dim('⎿ Đã bắt đầu hội thoại mới.'));
      case 'model':
        return rest ? chooseModel(rest.trim()) : setPicking(true);
      case 'compact':
        return void work('tóm tắt', async (signal) => {
          await agent.compact(aliasRef.current, signal);
          info(chalk.dim('⎿ Đã tóm tắt hội thoại.'));
        });
      case 'cost': {
        const lines = [...ledger.rows].map(([a, r]) => {
          const cost = r.subscription ? 'theo gói' : r.priced ? usd(r.cost) : 'chưa khai báo giá';
          return `  ${a.padEnd(18)} ${cost.padEnd(18)} vào ${kilo(r.usage.input + r.usage.cacheWrite)} · cache ${kilo(r.usage.cacheRead)} · ra ${kilo(r.usage.output)}`;
        });
        return info(lines.length ? `${lines.join('\n')}\n  ${chalk.bold(`Tổng ước tính: ${usd(ledger.cost)}`)}` : chalk.dim('Chưa gọi model nào trong lần mở này.'));
      }
      case 'skills':
        return info(
          skills.length
            ? skills.map((s) => `  /${s.name.padEnd(22)} ${chalk.dim(`${skillModel(s) ? `[${skillModel(s)}] ` : ''}${oneLine(s.description, Math.max(columns - 34, 30))}`)}`).join('\n')
            : chalk.dim('Chưa có skill. Đặt vào ~/.claude/skills/<tên>/SKILL.md hoặc .openw/skills/<tên>/SKILL.md'),
        );
      case 'mcp':
        return info(
          mcp.status.length
            ? mcp.status.map((s) => `  ${s.state === 'connected' ? chalk.green('✓') : s.state === 'failed' ? chalk.red('✗') : '○'} ${s.name.padEnd(20)} ${chalk.dim(sanitize(s.error ?? (s.state === 'disabled' ? 'đã tắt' : `${s.tools} tool`)))}`).join('\n')
            : chalk.dim('Chưa có MCP server. Khai báo "mcpServers" trong ~/.openw/config.json hoặc .mcp.json của dự án.'),
        );
      case 'help':
        return info(
          [
            ...COMMANDS.map(([c, d]) => `  /${c.padEnd(12)} ${chalk.dim(d)}`),
            `  /${'<skill>'.padEnd(12)} ${chalk.dim('chạy một skill')}`,
            `  @${'<model>'.padEnd(12)} ${chalk.dim('hỏi riêng câu này bằng model khác, vd: @re tóm tắt README')}`,
            '',
            chalk.dim('  shift+tab đổi chế độ quyền · esc dừng · ↑↓ câu đã gõ · alt+enter hoặc \\ + enter xuống dòng'),
            chalk.dim('  Thêm model: chạy `openw add` ngoài terminal'),
          ].join('\n'),
        );
    }
    const skill = skills.find((s) => s.name === name);
    if (!skill) return add({ kind: 'error', text: chalk.red(`Không có lệnh hay skill "/${name}". Gõ /help.`) });
    let body: string;
    try {
      body = renderSkill(skill, rest.trim());
    } catch (e: any) {
      return add({ kind: 'error', text: chalk.red(e.message) });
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
    return all.filter((s) => s.label.slice(1).toLowerCase().startsWith(q));
  };

  // Esc must also work while a tool runs and the prompt is inactive.
  const dialog = !feedbackFor && asks[0];
  const context = agent.contextTokens(alias);
  const window = config.models[alias]?.contextWindow ?? 128_000;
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
        <Box marginTop={1}>
          <Text color={ACCENT}>{'● '}</Text>
          <Box flexShrink={1}><Text>{tail}</Text></Box>
        </Box>
      )}
      {running.slice(-6).map((r, i) => (
        <Box key={i} marginLeft={r.depth * 2}>
          <Text wrap="truncate-end"><Text dimColor>○ </Text>{describeCall(r.key.name, r.key.input)}</Text>
        </Box>
      ))}
      {busy && !dialog && <Working startedAt={busy.since} received={() => received.current} label={busy.label} />}
      {queued.map((q, i) => <Text key={i} dimColor>{`  chờ: ${oneLine(q)}`}</Text>)}
      {dialog ? (
        <AskDialog key={dialog.id} pending={dialog} onFeedback={() => setFeedbackFor(dialog)} />
      ) : picking ? (
        <Box flexDirection="column" borderStyle="round" borderColor={ACCENT} paddingX={1} marginTop={1}>
          <Text bold>Chọn model</Text>
          <Box marginTop={1}>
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
          <Text dimColor>Enter để chọn và đặt làm mặc định · Esc để thoát</Text>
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
            placeholder={feedbackFor ? 'Nên làm gì khác? (esc để dừng hẳn)' : 'Hỏi gì đó, / để xem lệnh, @ để chọn model cho câu này'}
          />
          <Box justifyContent="space-between" paddingX={1}>
            <Text color={mode === 'yolo' ? 'red' : undefined} dimColor={mode === 'default'} wrap="truncate-end">
              {exitHint ? 'Nhấn ctrl+c lần nữa để thoát' : `${MODE_LABEL[mode]} (shift+tab)`}
            </Text>
            <Text dimColor wrap="truncate-end">
              {`${alias} · ${isCli ? 'gói Claude' : `${Math.min(Math.round((context / window) * 100), 100)}% ngữ cảnh`} · ${usd(ledger.cost)}`}
            </Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
