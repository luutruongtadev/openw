import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { home } from './config.js';

export type Mode = 'default' | 'acceptEdits' | 'plan' | 'yolo';
export type Decision = { kind: 'allow' } | { kind: 'deny'; reason: string } | { kind: 'ask'; remember?: { key: string; label: string } };

/** Resolves symlinks even when the last path segments do not exist yet. */
export function realPath(p: string): string {
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...tail);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

export function isInside(dir: string, target: string): boolean {
  const rel = path.relative(realPath(dir), realPath(target));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

/** Files that hold secrets: reading them would send keys to whichever provider is active. */
function isSecret(p: string): boolean {
  const real = realPath(p);
  const base = path.basename(real);
  if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template)$/.test(base)) return true;
  return isInside(path.join(home(), 'config.json'), real);
}

/** Editing these can change what runs later (git hooks, agent settings), so acceptEdits never covers them. */
function isProtected(cwd: string, p: string): boolean {
  const parts = path.relative(realPath(cwd), realPath(p)).split(path.sep);
  return parts.some((s) => ['.git', '.claude', '.openw'].includes(s)) || parts.at(-1) === '.mcp.json';
}

/** `Bash(npm test:*)` allows a prefix, `Bash(ls)` an exact command, a bare name the whole tool. */
export function matchesRule(rule: string, tool: string, input: Record<string, unknown>): boolean {
  const m = /^([^()]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!m) return false;
  if (m[2] === undefined) return m[1] === tool || (m[1].endsWith('*') && tool.startsWith(m[1].slice(0, -1)));
  if (m[1] !== tool || tool !== 'Bash') return false;
  const command = String(input.command ?? '').trim();
  if (!m[2].endsWith(':*')) return command === m[2];
  const prefix = m[2].slice(0, -2);
  // A prefix says nothing about what is chained after it.
  if (/[;&|<>`$()\n\r]/.test(command)) return false;
  return command === prefix || command.startsWith(prefix + ' ');
}

export class Permissions {
  private remembered = new Set<string>();
  constructor(
    private cwd: string,
    public mode: Mode,
    private rules: string[],
    private readableDirs: string[] = [],
  ) {}

  remember(key: string): void {
    this.remembered.add(key);
  }

  /** McpCall reaches this only when it names no real tool; otherwise the tool inside it is judged. */
  decide(tool: string, input: Record<string, unknown>): Decision {
    if (this.mode === 'yolo' || tool === 'Skill' || tool === 'Agent' || tool === 'McpSearch' || tool === 'McpCall') return { kind: 'allow' };
    const target = path.resolve(this.cwd, expandHome(String(input.file_path ?? input.path ?? '.')));

    if (tool === 'Read' || tool === 'Glob' || tool === 'Grep') {
      if (isSecret(target)) return { kind: 'ask' };
      if ([this.cwd, ...this.readableDirs].some((d) => isInside(d, target))) return { kind: 'allow' };
      const dir = tool === 'Read' ? path.dirname(target) : target;
      return this.askOrRemembered(`read:${dir}`, `reading ${dir}`, tool, input);
    }

    if (this.mode === 'plan') {
      return {
        kind: 'deny',
        reason: 'Plan mode is on: only read-only tools may run. Present your plan and let the user switch modes (shift+tab).',
      };
    }

    if (tool === 'Write' || tool === 'Edit') {
      const safe = isInside(this.cwd, target) && !isProtected(this.cwd, target);
      if (safe && this.mode === 'acceptEdits') return { kind: 'allow' };
      return safe ? this.askOrRemembered('edit', 'file edits in this directory', tool, input) : { kind: 'ask' };
    }
    if (tool === 'Bash') return this.askOrRemembered(`bash:${input.command}`, 'this exact command', tool, input);
    if (tool === 'WebFetch') {
      let host = '';
      try {
        host = new URL(String(input.url)).host;
      } catch {
        // The tool itself reports the bad URL.
      }
      return this.askOrRemembered(`web:${host}`, `fetching from ${host}`, tool, input);
    }
    return this.askOrRemembered(`tool:${tool}`, tool, tool, input);
  }

  decideDelegation(model: string): Decision {
    if (this.mode === 'yolo') return { kind: 'allow' };
    return this.askOrRemembered(`agent:${model}`, `delegating to ${model}`, 'Agent', {});
  }

  private askOrRemembered(key: string, label: string, tool: string, input: Record<string, unknown>): Decision {
    if (this.remembered.has(key) || this.rules.some((r) => matchesRule(r, tool, input))) return { kind: 'allow' };
    return { kind: 'ask', remember: { key, label } };
  }
}
