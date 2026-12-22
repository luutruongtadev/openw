import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { VERSION, readJson, type Config, type McpServerConfig } from './config.js';
import type { ToolDef } from './types.js';

export type McpStatus = { name: string; state: 'connected' | 'failed' | 'disabled'; tools: number; error?: string };

export function projectMcp(cwd: string): { hash: string; servers: Record<string, McpServerConfig> } | undefined {
  const file = path.join(cwd, '.mcp.json');
  if (!fs.existsSync(file)) return undefined;
  const servers = readJson(file)?.mcpServers ?? {};
  if (!Object.keys(servers).length) return undefined;
  const hash = createHash('sha256').update(path.resolve(file)).update(JSON.stringify(servers)).digest('hex').slice(0, 32);
  return { hash, servers };
}

/** Claude Code servers < openw servers < trusted project servers. */
export function collectServers(config: Config, cwd: string): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  if (config.importClaudeMcp !== false) {
    let claude: any;
    try {
      claude = readJson(path.join(os.homedir(), '.claude.json'));
    } catch {
      // Claude Code may be rewriting this file; it is only an optional source.
    }
    Object.assign(out, claude?.mcpServers, claude?.projects?.[cwd]?.mcpServers);
  }
  Object.assign(out, config.mcpServers);
  const project = projectMcp(cwd);
  if (project && config.trustedMcp.includes(project.hash)) Object.assign(out, project.servers);
  return out;
}

export function expandEnv(value: string): string {
  return value.replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (_, name, fallback) => process.env[name] ?? fallback ?? '');
}
const expandAll = (o: Record<string, string> = {}) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, expandEnv(String(v))]));

/** Chat APIs accept [A-Za-z0-9_-]{1,64}; long names are shortened with a hash so they stay unique. */
export function toolName(server: string, tool: string): string {
  const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_');
  if (name.length <= 64) return name;
  return `${name.slice(0, 55)}_${createHash('sha256').update(`${server}/${tool}`).digest('hex').slice(0, 8)}`;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class McpHub {
  status: McpStatus[] = [];
  tools: ToolDef[] = [];
  private clients = new Map<string, Client>();
  private routes = new Map<string, { server: string; tool: string }>();

  async connect(servers: Record<string, McpServerConfig>, cwd: string): Promise<void> {
    const results = await Promise.all(
      Object.entries(servers).map(async ([name, cfg]) => {
        if (cfg.disabled) return { name, state: 'disabled' as const, list: [] };
        const client = new Client({ name: 'openw', version: VERSION });
        try {
          return await withTimeout(
            (async () => {
              await client.connect(this.transport(cfg, cwd));
              const list: any[] = [];
              let cursor: string | undefined;
              do {
                const page = await client.listTools({ cursor });
                list.push(...page.tools);
                cursor = page.nextCursor;
              } while (cursor);
              this.clients.set(name, client);
              return { name, state: 'connected' as const, list };
            })(),
            30_000,
            'connection',
          );
        } catch (e: any) {
          client.close().catch(() => {});
          return { name, state: 'failed' as const, list: [], error: String(e.message).slice(0, 300) };
        }
      }),
    );
    // Stable order keeps the tool list identical between runs, so prompt caches keep hitting.
    results.sort((a, b) => a.name.localeCompare(b.name));
    for (const r of results) {
      for (const t of r.list) {
        const name = toolName(r.name, t.name);
        if (this.routes.has(name)) continue;
        this.routes.set(name, { server: r.name, tool: t.name });
        this.tools.push({ name, description: (t.description ?? '').slice(0, 4000), schema: t.inputSchema });
      }
      this.status.push({ name: r.name, state: r.state, tools: r.list.length, error: 'error' in r ? r.error : undefined });
    }
  }

  private transport(cfg: McpServerConfig, cwd: string): any {
    if (cfg.url) {
      const url = new URL(expandEnv(cfg.url));
      const requestInit = { headers: expandAll(cfg.headers) };
      return cfg.type === 'sse' ? new SSEClientTransport(url, { requestInit }) : new StreamableHTTPClientTransport(url, { requestInit });
    }
    if (!cfg.command) throw new Error('missing "command" or "url"');
    return new StdioClientTransport({
      command: expandEnv(cfg.command),
      args: (cfg.args ?? []).map(expandEnv),
      env: { ...getDefaultEnvironment(), ...expandAll(cfg.env) },
      cwd,
      stderr: 'ignore',
    });
  }

  has(name: string): boolean {
    return this.routes.has(name);
  }

  async call(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<{ content: string; isError: boolean }> {
    const route = this.routes.get(name)!;
    const res: any = await this.clients.get(route.server)!.callTool({ name: route.tool, arguments: input }, undefined, {
      signal,
      timeout: 600_000,
    });
    const parts = (res.content ?? []).map((c: any) => {
      if (c.type === 'text') return c.text;
      if (c.type === 'resource') return c.resource?.text ?? `[resource ${c.resource?.uri}]`;
      if (c.type === 'resource_link') return `[resource ${c.uri}]`;
      return `[${c.type} content omitted: ${c.mimeType ?? 'unknown'}]`;
    });
    if (!parts.length && res.structuredContent) parts.push(JSON.stringify(res.structuredContent));
    return { content: parts.join('\n'), isError: !!res.isError };
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.clients.values()].map((c) => c.close()));
  }
}
