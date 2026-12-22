import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { expandHome } from './permissions.js';
import type { ToolDef } from './types.js';

export type ToolContext = { cwd: string; signal: AbortSignal };
type Input = Record<string, any>;
type Tool = ToolDef & { run: (input: Input, ctx: ToolContext) => Promise<string> };

const MAX_OUTPUT = 30_000;

export function clip(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n\n... [${text.length - 2 * half} characters omitted] ...\n\n${text.slice(-half)}`;
}

const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });
const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required });
const abs = (ctx: ToolContext, p?: string) => path.resolve(ctx.cwd, expandHome(p ?? '.'));

const IGNORE = ['**/node_modules/**', '**/.git/**'];

export function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

export function shell(command: string): [string, string[]] {
  if (process.platform !== 'win32') return ['/bin/bash', ['-c', command]];
  const bash = [
    process.env.OPENW_SHELL,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs\\Git\\bin\\bash.exe'),
  ].find((p) => p && fs.existsSync(p));
  return bash ? [bash, ['-c', command]] : ['powershell.exe', ['-NoProfile', '-Command', command]];
}

function run(
  cmd: string,
  args: string[],
  ctx: ToolContext,
  timeout: number,
): Promise<{ code: number | null; out: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: ctx.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let head = '';
    let tail = '';
    const add = (s: string) => {
      // Bounded, so a runaway command cannot exhaust memory.
      if (head.length < MAX_OUTPUT) head += s;
      else tail = (tail + s).slice(-MAX_OUTPUT);
    };
    child.stdout.setEncoding('utf8').on('data', add);
    child.stderr.setEncoding('utf8').on('data', add);
    let timedOut = false;
    const kill = () => child.pid && killTree(child.pid);
    const timer = setTimeout(() => ((timedOut = true), kill()), timeout);
    ctx.signal.addEventListener('abort', kill, { once: true });
    if (ctx.signal.aborted) kill();
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', kill);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, out: head + tail, timedOut });
    };
    child.on('error', (e) => {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', kill);
      reject(e);
    });
    child.on('close', finish);
    // A background process ("server &") keeps the pipes open; don't wait for it.
    child.on('exit', (code) => setTimeout(finish, 300, code));
  });
}

async function grepFallback(input: Input, ctx: ToolContext): Promise<string> {
  const re = new RegExp(input.pattern, input.ignore_case ? 'i' : '');
  const root = abs(ctx, input.path);
  const single = fs.statSync(root).isFile();
  const files = single
    ? [root]
    : await fg(input.glob ? (input.glob.includes('/') ? input.glob : `**/${input.glob}`) : '**/*', { cwd: root, ignore: IGNORE, absolute: true });
  const lines: string[] = [];
  for (const f of files) {
    if (ctx.signal.aborted || lines.length > 1000) break;
    const buf = await fs.promises.readFile(f).catch(() => undefined);
    if (!buf || buf.length > 5_000_000 || buf.subarray(0, 8000).includes(0)) continue;
    const rel = path.relative(ctx.cwd, f);
    if (input.files_only) {
      if (buf.toString().split('\n').some((l) => re.test(l))) lines.push(rel);
      continue;
    }
    buf.toString().split('\n').forEach((l, i) => re.test(l) && lines.push(`${rel}:${i + 1}:${l.slice(0, 500)}`));
  }
  return lines.join('\n') || 'No matches found';
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<a\b[^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<(br|\/p|\/div|\/li|\/h\d|\/tr)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => (Number(n) <= 0x10ffff ? String.fromCodePoint(Number(n)) : ''))
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*\n\s*/g, '\n\n')
    .trim();
}

export const builtinTools: Tool[] = [
  {
    name: 'Read',
    description: 'Read a text file. Returns lines prefixed with their line number and a tab. Reads up to 2000 lines; use offset/limit for more.',
    schema: obj({ file_path: str('File path'), offset: int('First line, starting at 1'), limit: int('Number of lines') }, ['file_path']),
    async run(input, ctx) {
      const file = abs(ctx, input.file_path);
      const buf = await fs.promises.readFile(file);
      if (buf.subarray(0, 8000).includes(0)) throw new Error('This is a binary file and cannot be read as text.');
      const lines = buf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
      const start = Math.max((input.offset ?? 1) - 1, 0);
      const slice = lines.slice(start, start + (input.limit ?? 2000));
      let body = '';
      let shown = 0;
      for (const l of slice) {
        const row = `${start + shown + 1}\t${l.length > 2000 ? l.slice(0, 2000) + '... [line cut]' : l}\n`;
        if (shown && body.length + row.length > 100_000) break;
        body += row;
        shown++;
      }
      const end = start + shown;
      return body + (end < lines.length ? `[Showing lines ${start + 1}-${end} of ${lines.length}. Use offset to continue.]` : '');
    },
  },
  {
    name: 'Write',
    description: 'Create a file or overwrite it completely. Prefer Edit for changing part of an existing file.',
    schema: obj({ file_path: str('File path'), content: str('Full file content') }, ['file_path', 'content']),
    async run(input, ctx) {
      const file = abs(ctx, input.file_path);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, input.content);
      return `Wrote ${input.content.split('\n').length} lines to ${file}`;
    },
  },
  {
    name: 'Edit',
    description:
      'Replace exact text in a file. Read the file first. old_string must match exactly (without line-number prefixes) and be unique unless replace_all is true.',
    schema: obj(
      {
        file_path: str('File path'),
        old_string: str('Exact text to replace'),
        new_string: str('Replacement text'),
        replace_all: { type: 'boolean', description: 'Replace every occurrence' },
      },
      ['file_path', 'old_string', 'new_string'],
    ),
    async run(input, ctx) {
      const file = abs(ctx, input.file_path);
      const text = await fs.promises.readFile(file, 'utf8');
      let { old_string: from, new_string: to } = input;
      if (!from) throw new Error('old_string is empty. Use Write to create a file.');
      if (from === to) throw new Error('old_string and new_string are identical.');
      if (!text.includes(from) && text.includes('\r\n')) {
        // Read shows CRLF files with plain newlines, so models send plain newlines back.
        from = from.replace(/\r?\n/g, '\r\n');
        to = to.replace(/\r?\n/g, '\r\n');
      }
      const count = text.split(from).length - 1;
      if (!count) throw new Error('old_string was not found. Read the file again and copy the text exactly, including whitespace.');
      if (count > 1 && !input.replace_all) throw new Error(`old_string appears ${count} times. Add surrounding lines to make it unique, or set replace_all.`);
      await fs.promises.writeFile(file, text.split(from).join(to));
      return `Replaced ${count} occurrence${count > 1 ? 's' : ''} in ${file}`;
    },
  },
  {
    name: 'Bash',
    description:
      'Run a shell command in the project directory and return its output. Each call starts a fresh shell, so `cd` does not persist. There is no stdin: use non-interactive flags. Prefer Read/Grep/Glob over cat/grep/find.',
    schema: obj({ command: str('Command to run'), timeout: int('Timeout in milliseconds, default 120000, max 600000') }, ['command']),
    async run(input, ctx) {
      const timeout = Math.min(Math.max(input.timeout ?? 120_000, 1000), 600_000);
      const { code, out, timedOut } = await run(...shell(input.command), ctx, timeout);
      const text = clip(out.trimEnd());
      if (timedOut) throw new Error(`Timed out after ${timeout / 1000}s\n${text}`);
      if (code !== 0) throw new Error(`Exit code ${code}\n${text}`);
      return text || '(no output)';
    },
  },
  {
    name: 'Glob',
    description: 'Find files by glob pattern such as "src/**/*.ts". Skips node_modules and .git.',
    schema: obj({ pattern: str('Glob pattern'), path: str('Directory to search, default is the project directory') }, ['pattern']),
    async run(input, ctx) {
      if (path.isAbsolute(input.pattern) || input.pattern.split(/[\\/]/).includes('..')) {
        throw new Error('pattern must be relative and stay inside `path`. Put the directory in `path` instead.');
      }
      const root = abs(ctx, input.path);
      const files = (await fg(input.pattern, { cwd: root, ignore: IGNORE, dot: true, followSymbolicLinks: false })).sort();
      if (!files.length) return 'No files found';
      const more = files.length > 500 ? `\n[${files.length - 500} more files not shown]` : '';
      return files.slice(0, 500).map((f) => path.relative(ctx.cwd, path.join(root, f)) || f).join('\n') + more;
    },
  },
  {
    name: 'Grep',
    description: 'Search file contents with a regular expression. Returns file:line:text.',
    schema: obj(
      {
        pattern: str('Regular expression'),
        path: str('File or directory, default is the project directory'),
        glob: str('Only search files matching this glob, e.g. "*.ts"'),
        ignore_case: { type: 'boolean' },
        files_only: { type: 'boolean', description: 'Only list matching file names' },
      },
      ['pattern'],
    ),
    async run(input, ctx) {
      const target = abs(ctx, input.path);
      const args = ['--no-config', '--color=never', '--max-columns=500', '--max-columns-preview'];
      args.push(...(input.files_only ? ['-l'] : ['-n', '--with-filename', '--no-heading']));
      if (input.ignore_case) args.push('-i');
      if (input.glob) args.push('--glob', input.glob);
      // Last glob wins: secrets stay out of results unless the file was named and approved.
      args.push('--glob', '!**/.env', '--glob', '!**/.env.*');
      args.push('-e', input.pattern, '--', path.relative(ctx.cwd, target) || '.');
      try {
        const { code, out } = await run('rg', args, ctx, 60_000);
        if (code === 1) return 'No matches found';
        if (code !== 0 && !out) throw new Error(`rg exited with ${code}`);
        return clip(out.replace(/^\.[\\/]/gm, '').trimEnd());
      } catch (e: any) {
        if (e.code !== 'ENOENT') throw e;
        return clip(await grepFallback(input, ctx));
      }
    },
  },
  {
    name: 'WebFetch',
    description: 'Download a web page or text file over HTTP(S) and return it as plain text.',
    schema: obj({ url: str('Full URL') }, ['url']),
    async run(input, ctx) {
      let url = new URL(input.url);
      if (!/^https?:$/.test(url.protocol)) throw new Error('Only http and https URLs are supported.');
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]);
      for (let hop = 0; hop < 6; hop++) {
        const res = await fetch(url, { redirect: 'manual', signal, headers: { 'user-agent': 'openw/0.1', accept: 'text/html,text/plain,*/*' } });
        const location = res.headers.get('location');
        if (res.status >= 300 && res.status < 400 && location) {
          const next = new URL(location, url);
          // Permission was given for one host only.
          if (next.host !== url.host) return `Redirects to another host: ${next.href}\nCall WebFetch again with that URL to follow it.`;
          url = next;
          continue;
        }
        const type = res.headers.get('content-type') ?? '';
        if (!/text|json|xml|javascript|yaml/.test(type) && type) throw new Error(`Unsupported content type: ${type}`);
        const body = await res.text();
        const text = clip(/html/.test(type) ? htmlToText(body) : body);
        if (!res.ok) throw new Error(`HTTP ${res.status}\n${text.slice(0, 2000)}`);
        return text || '(empty page)';
      }
      throw new Error('Too many redirects.');
    },
  },
];

/** Small models often send "10" for 10 or forget a field; fix the former, explain the latter. */
export function validateInput(schema: any, input: Record<string, unknown>): string | undefined {
  for (const key of schema.required ?? []) {
    if (input[key] === undefined || input[key] === null) return `missing required parameter "${key}"`;
  }
  for (const [key, value] of Object.entries(input)) {
    const type = schema.properties?.[key]?.type;
    if (value === null) {
      delete input[key];
    } else if ((type === 'integer' || type === 'number') && typeof value !== 'number') {
      const n = typeof value === 'string' && value.trim() ? Number(value) : NaN;
      if (Number.isNaN(n)) return `parameter "${key}" must be a number`;
      input[key] = n;
    } else if (type === 'boolean' && typeof value !== 'boolean') {
      if (value !== 'true' && value !== 'false') return `parameter "${key}" must be true or false`;
      input[key] = value === 'true';
    } else if (type === 'string' && typeof value !== 'string') {
      return `parameter "${key}" must be a string`;
    }
  }
  return undefined;
}
