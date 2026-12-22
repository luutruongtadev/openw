import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson } from './config.js';
import { isInside, realPath, type Mode } from './permissions.js';
import { pluginData, type Plugin } from './skills.js';
import { killTree, shell } from './tools.js';
import type { Msg } from './types.js';

export const HOOK_EVENTS = [
  'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop', 'Stop', 'PreCompact',
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export type Hook = {
  event: HookEvent;
  plugin: Plugin;
  matcher?: string;
  command: string;
  args?: string[];
  shell?: string;
  timeout?: number;
  async?: boolean;
  if?: string;
  onFailure?: string;
};

export type Outcome = {
  /** Reason to block the action, or to keep going for Stop hooks. */
  block?: string;
  decision?: 'allow' | 'ask' | 'deny';
  updatedInput?: Record<string, unknown>;
  /** Replaces the tool's result. */
  output?: string;
  context: string[];
  /** Set when a hook ends the whole turn. */
  stop?: string;
};

const MAX_TEXT = 10_000;
const TOOL_EVENTS = new Set<string>(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
/** Events whose plain output is meant for the model. */
const PLAIN_CONTEXT = new Set<string>(['UserPromptSubmit', 'SessionStart', 'PreCompact']);
const DEFAULT_TIMEOUT: Partial<Record<HookEvent, number>> = { UserPromptSubmit: 30, SessionEnd: 1.5 };

/** Reads the hooks of the given plugins. What openw cannot run is reported, because a hook may be a safety check. */
export function loadPluginHooks(plugins: Plugin[]): { hooks: Hook[]; skipped: string[]; pluginIds: string[] } {
  const hooks: Hook[] = [];
  const skipped = new Set<string>();
  const ids = new Set<string>();
  for (const plugin of plugins) {
    const read = (file: string): any => {
      try {
        return isInside(plugin.root, file) ? readJson(file) : undefined;
      } catch (e: any) {
        skipped.add(`${plugin.name}: ${e.message}`);
      }
    };
    const declared = [read(path.join(plugin.root, '.claude-plugin', 'plugin.json'))?.hooks ?? []].flat();
    const files = new Set<string>();
    for (const source of ['hooks/hooks.json', ...declared]) {
      let json = source;
      if (typeof source === 'string') {
        const file = path.resolve(plugin.root, source);
        if (files.has(file)) continue;
        files.add(file);
        json = read(file);
      }
      for (const [event, groups] of Object.entries<any>(json?.hooks ?? json ?? {})) {
        if (!Array.isArray(groups)) continue;
        for (const group of groups) {
          for (const h of Array.isArray(group?.hooks) ? group.hooks : []) {
            ids.add(plugin.id);
            const skip = (why: string) => skipped.add(`${plugin.name}: ${event} hook (${why})`);
            if (!HOOK_EVENTS.includes(event as HookEvent)) skip('event not supported');
            else if (h?.type !== 'command' || typeof h.command !== 'string') skip(`type "${h?.type}" not supported`);
            else if (JSON.stringify([h.command, h.args]).includes('${user_config.')) skip('needs plugin settings only Claude Code can read');
            else if (matches(group.matcher, '') === undefined) skip(`bad matcher "${group.matcher}"`);
            else {
              hooks.push({
                event: event as HookEvent, plugin, matcher: group.matcher, command: h.command, args: Array.isArray(h.args) ? h.args.map(String) : undefined,
                shell: h.shell, timeout: typeof h.timeout === 'number' ? h.timeout : undefined, async: !!(h.async || h.asyncRewake), if: h.if, onFailure: h.onFailure,
              });
            }
          }
        }
      }
    }
  }
  return { hooks, skipped: [...skipped], pluginIds: [...ids] };
}

/** Plain names are compared whole, anything else is an unanchored regex. Undefined means the regex is broken. */
export function matches(matcher: unknown, target: string): boolean | undefined {
  if (matcher === undefined || matcher === null || matcher === '' || matcher === '*') return true;
  const m = String(matcher);
  // Older plugins still call the Agent tool by its former name.
  const targets = target === 'Agent' ? ['Agent', 'Task'] : [target];
  if (/^[\w\-\s,|]+$/.test(m)) return m.split(/[,|]/).some((x) => targets.includes(x.trim()));
  try {
    const re = new RegExp(m);
    return targets.some((t) => re.test(t));
  } catch {
    return undefined;
  }
}

const glob = (pattern: string, star: string) =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*\*\/|\*+/g, (m) => (m === '**/' ? '(?:.*/)?' : m === '*' ? star : '.*'))}$`, 's');

/** The `if` field: a permission rule such as `Bash(git *)`. When unsure the hook runs, since it may be a guard. */
export function ifMatches(rule: string | undefined, tool: string, input: Record<string, unknown>, cwd: string): boolean {
  if (!rule) return true;
  const m = /^([^()]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!m) return true;
  const sameTool = m[1].includes('*') ? glob(m[1], '.*').test(tool) : m[1] === tool || (m[1] === 'Edit' && tool === 'Write') || (m[1] === 'Task' && tool === 'Agent');
  if (!sameTool || m[2] === undefined || m[2] === '*') return sameTool;
  if (tool === 'Bash') {
    const spec = m[2].replace(/:\*$/, ' *');
    const re = glob(spec, '.*');
    return String(input.command ?? '')
      .split(/&&|\|\||[;|&\n`()]/)
      .map((c) => c.replace(/^[\s$]*(?:\w+=\S*\s+)*/, '').trim())
      .some((c) => re.test(c) || (spec.endsWith(' *') && c === spec.slice(0, -2)));
  }
  if (typeof input.file_path === 'string') {
    const file = path.resolve(cwd, input.file_path);
    const re = glob(m[2].replace(/^\.?\/+/, '').replace(/^~\//, ''), '[^/]*');
    return [path.relative(realPath(cwd), realPath(file)), file.replace(/^\/+/, ''), path.relative(os.homedir(), file), path.basename(file)].some((p) => re.test(p.split(path.sep).join('/')));
  }
  return true;
}

type Run = { code: number | null; stdout: string; stderr: string; error?: string };

export class Hooks {
  sessionId: string = randomUUID();
  private dir?: string;
  private warned = new Set<Hook>();

  constructor(
    readonly hooks: Hook[],
    private cwd: string,
    readonly skipped: string[] = [],
    /** Plugins whose hooks openw runs, so that the `claude` binary must not run them again. */
    readonly pluginIds: string[] = [],
  ) {}

  has(event: HookEvent): boolean {
    return this.hooks.some((h) => h.event === event);
  }

  /** Runs every hook for the event at once and combines what they say; the strictest answer wins. */
  async run(event: HookEvent, target: string, fields: Record<string, unknown>, mode: Mode, notice: (t: string) => void, signal?: AbortSignal): Promise<Outcome> {
    const input = (fields.tool_input ?? {}) as Record<string, unknown>;
    const due = this.hooks.filter(
      (h) => h.event === event && (event === 'Stop' || event === 'UserPromptSubmit' || matches(h.matcher, target)) && (!h.if || (TOOL_EVENTS.has(event) && ifMatches(h.if, target, input, this.cwd))),
    );
    const out: Outcome = { context: [] };
    if (!due.length) return out;
    const permission_mode = mode === 'yolo' ? 'bypassPermissions' : mode;
    const payload = JSON.stringify({ session_id: this.sessionId, cwd: this.cwd, permission_mode, hook_event_name: event, ...fields });
    const results = await Promise.all(due.map((h) => this.exec(h, payload, signal)));
    if (signal?.aborted) return out;
    const rank = { allow: 1, ask: 2, deny: 3 };
    results.forEach((r, i) => {
      const hook = due[i];
      const who = `Hook from plugin "${hook.plugin.name}"`;
      const block = (why: string) => (out.block = [out.block, why || `${who} gave no reason.`].filter(Boolean).join('\n'));
      const plain = r.stdout.trim();
      let json: any;
      if (plain.startsWith('{')) {
        try {
          json = JSON.parse(plain);
        } catch {
          if (r.code === 0) r.error = 'its output is not valid JSON';
        }
      }
      // A hook script that is simply missing must not trap the turn.
      const missing = r.code === 2 && !plain && /No such file|can't open/i.test(r.stderr) && ['Stop', 'SubagentStop', 'UserPromptSubmit'].includes(event);
      if (r.error || (r.code !== 0 && r.code !== 2) || missing) {
        const why = `${who} failed on ${event}: ${(r.error ?? r.stderr.trim().split('\n')[0]) || `exit code ${r.code}`}`.slice(0, 400);
        if (hook.onFailure === 'block' && (event === 'PreToolUse' || event === 'UserPromptSubmit')) return void block(why);
        if (!this.warned.has(hook)) notice(why);
        this.warned.add(hook);
        return;
      }
      const special = json?.hookSpecificOutput ?? {};
      if (r.code === 2) block(String(json?.reason ?? special.permissionDecisionReason ?? r.stderr).trim().slice(0, MAX_TEXT));
      else if (json?.decision === 'block' || json?.decision === 'deny') block(String(json.reason ?? ''));
      if (json?.systemMessage) notice(String(json.systemMessage).slice(0, MAX_TEXT));
      if (json?.continue === false) out.stop = String(json.stopReason ?? `${who} ended the turn.`);
      if (typeof special.additionalContext === 'string') out.context.push(special.additionalContext.slice(0, MAX_TEXT));
      else if (!json && plain && r.code === 0 && PLAIN_CONTEXT.has(event)) out.context.push(plain.slice(0, MAX_TEXT));
      const decision = special.permissionDecision ?? (json?.decision === 'approve' ? 'allow' : undefined);
      if (event === 'PreToolUse' && decision in rank) {
        if (decision === 'deny') block(String(special.permissionDecisionReason ?? ''));
        if (rank[decision as keyof typeof rank] > (out.decision ? rank[out.decision] : 0)) out.decision = decision;
        if (decision !== 'deny' && special.updatedInput && typeof special.updatedInput === 'object') out.updatedInput = special.updatedInput;
      } else if (event === 'PreToolUse' && special.updatedInput && typeof special.updatedInput === 'object') out.updatedInput = special.updatedInput;
      const replaced = special.updatedToolOutput ?? special.updatedMCPToolOutput;
      if (replaced !== undefined) out.output = typeof replaced === 'string' ? replaced : JSON.stringify(replaced);
    });
    return out;
  }

  private exec(hook: Hook, payload: string, signal?: AbortSignal): Promise<Run> {
    const data = pluginData(hook.plugin);
    const vars: Record<string, string> = { CLAUDE_PROJECT_DIR: this.cwd, CLAUDE_PLUGIN_ROOT: hook.plugin.root, CLAUDE_PLUGIN_DATA: data };
    const fill = (s: string) => s.replace(/\$\{(CLAUDE_\w+)\}/g, (all, k) => vars[k] ?? all);
    const [cmd, args] = hook.args
      ? [fill(hook.command), hook.args.map(fill)]
      : hook.shell === 'powershell'
        ? [process.platform === 'win32' ? 'powershell.exe' : 'pwsh', ['-NoProfile', '-Command', fill(hook.command)]]
        : shell(hook.command); // The shell expands the variables itself, which keeps paths with spaces intact.
    const cap = hook.event === 'SessionEnd' ? 60 : 3600;
    const ms = Math.min(hook.timeout ?? DEFAULT_TIMEOUT[hook.event] ?? 600, cap) * 1000;
    return new Promise((resolve) => {
      try {
        fs.mkdirSync(data, { recursive: true });
      } catch {
        // Only matters to hooks that store something, and they report it.
      }
      const background = !!hook.async;
      const child = spawn(cmd, args, {
        cwd: this.cwd,
        env: { ...process.env, ...vars },
        stdio: ['pipe', background ? 'ignore' : 'pipe', background ? 'ignore' : 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      const text = { stdout: '', stderr: '' };
      for (const k of ['stdout', 'stderr'] as const) child[k]?.setEncoding('utf8').on('data', (d: string) => text[k].length < 1_000_000 && (text[k] += d));
      const kill = () => child.pid && killTree(child.pid);
      let error: string | undefined;
      const timer = setTimeout(() => ((error = `timed out after ${ms / 1000}s`), kill()), ms);
      let settled = false;
      const finish = (code: number | null, why?: string) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', kill);
        if (settled) return;
        settled = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({ code, ...text, error: why ?? error });
      };
      child.on('error', (e) => finish(null, e.message));
      child.stdin!.on('error', () => {}); // Many hooks never read their input.
      child.stdin!.end(payload);
      if (background) {
        child.on('exit', () => clearTimeout(timer));
        child.unref();
        timer.unref();
        settled = true;
        return resolve({ code: 0, stdout: '', stderr: '' });
      }
      signal?.addEventListener('abort', kill, { once: true });
      if (signal?.aborted) kill();
      child.on('close', (code) => finish(code));
      // Something the hook left running keeps the pipes open; don't wait for it.
      child.on('exit', (code) => setTimeout(finish, 300, code));
    });
  }

  /** Hooks written for Claude Code may read the conversation from a file in its format. */
  writeTranscript(name: string, history: Msg[]): string {
    this.dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'openw-hooks-'));
    const file = path.join(this.dir, `${name}.jsonl`);
    const lines = history.map((m) => {
      const content =
        m.role === 'user'
          ? [{ type: 'text', text: m.content }]
          : m.role === 'tool'
            ? m.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, is_error: !!r.isError }))
            : [...(m.text ? [{ type: 'text', text: m.text }] : []), ...m.toolCalls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input }))];
      const role = m.role === 'assistant' ? 'assistant' : 'user';
      return JSON.stringify({ type: role, sessionId: this.sessionId, cwd: this.cwd, message: { role, content } });
    });
    fs.writeFileSync(file, lines.map((l) => `${l}\n`).join(''), { mode: 0o600 });
    return file;
  }

  close(): void {
    if (this.dir) fs.rmSync(this.dir, { recursive: true, force: true });
    this.dir = undefined;
  }
}
