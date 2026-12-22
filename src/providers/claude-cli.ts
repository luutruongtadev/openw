import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Bridge } from '../bridge.js';
import type { ResolvedModel } from '../config.js';
import { killTree } from '../tools.js';
import type { Msg, Usage } from '../types.js';

const PREFIX = 'mcp__openw__';

export type CliRequest = {
  disabledPlugins?: string[];
  model: ResolvedModel;
  claudePath?: string;
  cwd: string;
  system: string;
  prompt: string;
  resume?: string;
  /** Without a bridge the run has no tools at all. */
  bridge?: Bridge;
  signal: AbortSignal;
  onText: (delta: string) => void;
  onMessage: (msg: Msg) => void;
};

function findOnPath(name: string): string | undefined {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd'] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

export const findClaude = (configured?: string) => configured ?? findOnPath('claude');

/**
 * Runs one turn through the official `claude` binary, which is the supported way
 * to use a Claude subscription. openw never reads or stores its login.
 */
export async function runClaudeCli(req: CliRequest): Promise<{ sessionId?: string; usage: Usage; warning?: string }> {
  const bin = findClaude(req.claudePath);
  if (!bin) throw new Error('Claude Code is not installed. Install it, then run `claude` to sign in: https://code.claude.com/docs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openw-'));
  try {
    const systemFile = path.join(dir, 'system.txt');
    const mcpFile = path.join(dir, 'mcp.json');
    fs.writeFileSync(systemFile, req.system, { mode: 0o600 });
    const servers = req.bridge
      ? { openw: { type: 'http', url: req.bridge.url, headers: { Authorization: `Bearer ${req.bridge.token}` } } }
      : {};
    fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });

    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--model', req.model.model,
      // Built-ins off: every tool goes through openw.
      '--tools', '',
      '--strict-mcp-config',
      '--mcp-config', mcpFile,
      '--append-system-prompt-file', systemFile,
      // -p skips Claude Code's trust dialog, so project settings (hooks) must not load.
      '--setting-sources', 'user',
      '--disable-slash-commands',
    ];
    if (req.disabledPlugins?.length) {
      // openw runs these plugins' hooks itself; claude would run them a second time.
      const settingsFile = path.join(dir, 'settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify({ enabledPlugins: Object.fromEntries(req.disabledPlugins.map((id) => [id, false])) }));
      args.push('--settings', settingsFile);
    }
    if (req.bridge) args.push('--allowedTools', 'mcp__openw');
    if (req.model.effort) args.push('--effort', req.model.effort);
    if (req.resume) args.push('--resume', req.resume);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ENABLE_TOOL_SEARCH: 'false',
      // A tool call may sit waiting for the user to approve it.
      MCP_TOOL_TIMEOUT: String(24 * 3600 * 1000),
      NO_PROXY: [process.env.NO_PROXY ?? process.env.no_proxy, '127.0.0.1'].filter(Boolean).join(','),
    };
    env.no_proxy = env.NO_PROXY;
    // With these set, claude would bill the API instead of using the subscription.
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;

    const viaShell = bin.endsWith('.cmd');
    const child = spawn(viaShell ? `"${bin}"` : bin, viaShell ? args.map((a) => `"${a}"`) : args, {
      cwd: req.cwd,
      env,
      shell: viaShell,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const kill = () => child.pid && killTree(child.pid);
    req.signal.addEventListener('abort', kill, { once: true });
    if (req.signal.aborted) kill();
    const exited = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    exited.catch(() => {});
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr = (stderr + d).slice(-4000)));
    child.stdin.on('error', () => {});
    child.stdin.end(req.prompt);

    const toolNames = new Map<string, string>();
    let sessionId: string | undefined;
    let result: any;
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.parent_tool_use_id) continue;
      if (ev.type === 'system' && ev.subtype === 'init') sessionId = ev.session_id;
      else if (ev.type === 'stream_event') {
        const d = ev.event?.delta;
        if (ev.event?.type === 'content_block_delta' && d?.type === 'text_delta') req.onText(d.text);
      } else if (ev.type === 'assistant') {
        // API errors also arrive as assistant text; they are reported from `result` below.
        if (ev.error) continue;
        const blocks: any[] = ev.message?.content ?? [];
        const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
        const toolCalls = blocks
          .filter((b) => b.type === 'tool_use')
          .map((b) => {
            const name = b.name.startsWith(PREFIX) ? b.name.slice(PREFIX.length) : b.name;
            toolNames.set(b.id, name);
            return { id: b.id, name, input: b.input ?? {} };
          });
        if (text || toolCalls.length) req.onMessage({ role: 'assistant', text, toolCalls });
      } else if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
        const results = ev.message.content
          .filter((b: any) => b.type === 'tool_result')
          .map((b: any) => ({
            id: b.tool_use_id,
            name: toolNames.get(b.tool_use_id) ?? 'tool',
            content: typeof b.content === 'string' ? b.content : (b.content ?? []).map((c: any) => c.text ?? '').join('\n'),
            isError: !!b.is_error,
          }));
        if (results.length) req.onMessage({ role: 'tool', results });
      } else if (ev.type === 'result') result = ev;
    }
    const code = await exited.finally(() => req.signal.removeEventListener('abort', kill));
    req.signal.throwIfAborted();
    if (!result || result.is_error) {
      const why = result?.result || result?.errors?.join('; ') || stderr.trim() || `claude exited with code ${code}`;
      const hint = /log ?in|authenticat|401|oauth/i.test(why) ? ' (run `claude`, then /login)' : '';
      throw new Error(`Claude Code: ${String(why).slice(0, 800)}${hint}`);
    }
    const u = result.usage ?? {};
    return {
      sessionId: result.session_id ?? sessionId,
      usage: {
        input: u.input_tokens ?? 0,
        output: u.output_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0,
        cacheWrite: u.cache_creation_input_tokens ?? 0,
      },
      warning: result.stop_reason === 'refusal' ? 'The model declined this request. Try another one with /model.' : undefined,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
