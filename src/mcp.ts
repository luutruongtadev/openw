import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UnauthorizedError, auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { VERSION, readJson, type Config, type McpServerConfig } from './config.js';
import { authProvider, getAuth, listenForCallback, setAuth, type Callback } from './mcp-auth.js';
import { isInside } from './permissions.js';
import type { Plugin } from './skills.js';
import type { ToolDef } from './types.js';

export type McpStatus = { name: string; state: 'connected' | 'failed' | 'disabled' | 'login'; tools: number; error?: string; fromPlugin?: boolean };

export function projectMcp(cwd: string): { hash: string; servers: Record<string, McpServerConfig> } | undefined {
  const file = path.join(cwd, '.mcp.json');
  if (!fs.existsSync(file)) return undefined;
  const servers = readJson(file)?.mcpServers ?? {};
  if (!Object.keys(servers).length) return undefined;
  const hash = createHash('sha256').update(path.resolve(file)).update(JSON.stringify(servers)).digest('hex').slice(0, 32);
  return { hash, servers };
}

/** MCP servers of the given plugins, named `plugin:server`. */
export function pluginServers(plugins: Plugin[]): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const plugin of plugins) {
    const data = path.join(os.homedir(), '.claude', 'plugins', 'data', plugin.id.replace(/[^A-Za-z0-9_-]/g, '-'));
    const fill = (v: unknown): any => {
      if (typeof v === 'string') return v.replaceAll('${CLAUDE_PLUGIN_ROOT}', () => plugin.root).replaceAll('${CLAUDE_PLUGIN_DATA}', () => data);
      if (Array.isArray(v)) return v.map(fill);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
      return v;
    };
    const read = (file: string): any => {
      try {
        return isInside(plugin.root, file) ? readJson(file) : undefined;
      } catch {
        return undefined; // One broken plugin must not stop the others.
      }
    };
    const declared = [read(path.join(plugin.root, '.claude-plugin', 'plugin.json'))?.mcpServers ?? []].flat();
    for (const source of ['.mcp.json', ...declared]) {
      const json = typeof source === 'string' ? read(path.resolve(plugin.root, source)) : source;
      for (const [name, cfg] of Object.entries<any>(json?.mcpServers ?? json ?? {})) {
        if (!cfg || typeof cfg !== 'object' || (!cfg.command && !cfg.url)) continue;
        const server: McpServerConfig = { ...fill(cfg), fromPlugin: true };
        if (server.command) server.env = { CLAUDE_PLUGIN_ROOT: plugin.root, CLAUDE_PLUGIN_DATA: data, ...server.env };
        out[`${plugin.name}:${name}`] = server;
      }
    }
  }
  return out;
}

/** Plugin servers < Claude Code servers < openw servers < trusted project servers. */
export function collectServers(config: Config, cwd: string, plugins: Plugin[] = []): Record<string, McpServerConfig> {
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
  const fromPlugins = config.importClaudeMcp === false ? {} : pluginServers(plugins);
  // `"plugin:server": { "disabled": true }` adjusts a plugin's server instead of replacing it.
  for (const [name, cfg] of Object.entries(config.mcpServers)) out[name] = { ...fromPlugins[name], ...cfg };
  const project = projectMcp(cwd);
  if (project && config.trustedMcp.includes(project.hash)) Object.assign(out, project.servers);
  // Several plugins may bring the same service; its tools should be offered once.
  const urls = new Set(Object.values(out).map((s) => s.url));
  for (const [name, cfg] of Object.entries(fromPlugins)) {
    if (name in out || (cfg.url && urls.has(cfg.url))) continue;
    out[name] = cfg;
    urls.add(cfg.url);
  }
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

/** Characters of tool definitions sent with every request, roughly 7k tokens. */
const TOOLS_BUDGET = 25_000;

/** Servers started through npx or uvx must reach the network the way this process does. API keys are not passed on. */
const networkEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([k, v]) => v && /^(https?_proxy|no_proxy|all_proxy|node_extra_ca_certs|ssl_cert_(file|dir)|npm_config_.*)$/i.test(k) && !/auth|token|password/i.test(k),
    ),
  ) as Record<string, string>;

const LOGIN_RECHECK_MS = 24 * 3600_000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Node reports network errors as "fetch failed" and hides the reason one level down. */
const describe = (e: any) => String((e?.message === 'fetch failed' && (e.cause?.message || e.cause?.code)) || e?.message || e);
const needsLogin = (e: any) => e instanceof UnauthorizedError || e?.code === 401;

async function listTools(client: Client): Promise<any[]> {
  const list: any[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools({ cursor });
    list.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return list;
}

function remote(cfg: McpServerConfig, provider?: ReturnType<typeof authProvider>) {
  const url = new URL(expandEnv(cfg.url!));
  const options = { requestInit: { headers: expandAll(cfg.headers) }, authProvider: provider };
  return cfg.type === 'sse' ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options);
}

/** Logs in to a server through the browser and returns how many tools it offers. */
export async function login(cfg: McpServerConfig, open: (url: URL, callback: Callback) => void): Promise<number> {
  const url = expandEnv(cfg.url!);
  const callback = await listenForCallback(cfg.oauth?.callbackPort);
  const before = getAuth(url);
  try {
    // The callback port changes between logins, so the client is registered again each time.
    const client = cfg.oauth?.clientId ? { client_id: cfg.oauth.clientId, client_secret: cfg.oauth.clientSecret && expandEnv(cfg.oauth.clientSecret) } : undefined;
    setAuth(url, { client, tokens: undefined });
    const provider = authProvider(url, { ...callback, open: (u) => open(u, callback) });
    const count = async (transport: any) => {
      const c = new Client({ name: 'openw', version: VERSION });
      try {
        return await withTimeout(c.connect(transport).then(() => listTools(c)), 60_000, 'connection').then((l) => l.length);
      } finally {
        c.close().catch(() => {});
      }
    };
    const transport = remote(cfg, provider);
    try {
      const tools = await count(transport);
      // Some servers list their tools to anyone and only ask for a login when one is used.
      const result = await auth(provider, { serverUrl: url }).catch((e) => {
        throw new Error(`the server answers without a login, and starting one failed: ${describe(e)}`);
      });
      if (result === 'AUTHORIZED') return tools;
    } catch (e: any) {
      if (!(e instanceof UnauthorizedError)) throw new Error(describe(e));
    }
    await transport.finishAuth(await withTimeout(callback.code, 300_000, 'login'));
    return await count(remote(cfg, provider));
  } catch (e) {
    // A failed attempt must not cost the user a login that still works.
    if (!getAuth(url).tokens) setAuth(url, Object.keys(before).length ? before : undefined);
    throw e;
  } finally {
    callback.close();
  }
}

export class McpHub {
  status: McpStatus[] = [];
  tools: ToolDef[] = [];
  /** Tools too bulky to send with every request; models look them up by name first. */
  deferred: ToolDef[] = [];
  private clients = new Map<string, Client>();
  private routes = new Map<string, { server: string; tool: string }>();

  async connect(servers: Record<string, McpServerConfig>, cwd: string): Promise<void> {
    const results = await Promise.all(
      Object.entries(servers).map(async ([name, cfg]) => {
        if (cfg.disabled) return { name, state: 'disabled' as const, list: [] };
        const url = cfg.url && expandEnv(cfg.url);
        if (url && cfg.fromPlugin && Date.now() - (getAuth(url).needsLogin ?? 0) < LOGIN_RECHECK_MS) return { name, state: 'login' as const, list: [] };
        const client = new Client({ name: 'openw', version: VERSION });
        try {
          return await withTimeout(
            (async () => {
              await client.connect(this.transport(cfg, cwd));
              const list = await listTools(client);
              this.clients.set(name, client);
              return { name, state: 'connected' as const, list };
            })(),
            url && cfg.fromPlugin ? 10_000 : 30_000,
            'connection',
          );
        } catch (e: any) {
          client.close().catch(() => {});
          if (url && needsLogin(e)) {
            if (cfg.fromPlugin) setAuth(url, { needsLogin: Date.now() });
            return { name, state: 'login' as const, list: [] };
          }
          return { name, state: 'failed' as const, list: [], error: describe(e).slice(0, 300) };
        }
      }),
    );
    // Stable order keeps the tool list identical between runs, so prompt caches keep hitting.
    results.sort((a, b) => a.name.localeCompare(b.name));
    for (const r of results) {
      for (const t of r.list) {
        const name = toolName(servers[r.name].fromPlugin ? `plugin_${r.name}` : r.name, t.name);
        if (this.routes.has(name)) continue;
        this.routes.set(name, { server: r.name, tool: t.name });
        this.tools.push({ name, description: (t.description ?? '').slice(0, 4000), schema: t.inputSchema });
      }
      this.status.push({ name: r.name, state: r.state, tools: r.list.length, error: 'error' in r ? r.error : undefined, fromPlugin: servers[r.name].fromPlugin });
    }
    // Plugins can bring hundreds of tools the user never picked one by one, so they go first.
    const size = (tools: ToolDef[]) => JSON.stringify(tools).length;
    const picked = this.tools.filter((t) => !servers[this.routes.get(t.name)!.server].fromPlugin);
    if (size(this.tools) > TOOLS_BUDGET) this.deferred = size(picked) > TOOLS_BUDGET ? this.tools : this.tools.filter((t) => !picked.includes(t));
  }

  private transport(cfg: McpServerConfig, cwd: string): any {
    if (cfg.url) {
      const url = expandEnv(cfg.url);
      // Only with a saved login: otherwise the SDK would register a client with every server it meets.
      return remote(cfg, getAuth(url).tokens ? authProvider(url) : undefined);
    }
    if (JSON.stringify(cfg).includes('${user_config.')) throw new Error('it needs plugin settings that only Claude Code can read');
    if (!cfg.command) throw new Error('missing "command" or "url"');
    return new StdioClientTransport({
      command: expandEnv(cfg.command),
      args: (cfg.args ?? []).map(expandEnv),
      env: { ...getDefaultEnvironment(), ...networkEnv(), ...expandAll(cfg.env) },
      cwd,
      stderr: 'ignore',
    });
  }

  get direct(): ToolDef[] {
    return this.tools.filter((t) => !this.deferred.includes(t));
  }

  /** One line per server, for the system prompt. */
  deferredListing(): string {
    const servers = new Map<string, string[]>();
    for (const t of this.deferred) {
      const { server, tool } = this.routes.get(t.name)!;
      servers.set(server, [...(servers.get(server) ?? []), tool]);
    }
    return [...servers].map(([s, tools]) => `- ${s}: ${tools.slice(0, 40).join(', ')}${tools.length > 40 ? `, and ${tools.length - 40} more` : ''}`).join('\n');
  }

  /** Ranks deferred tools by how many words of the query they mention, names counting more. */
  search(query: string): ToolDef[] {
    const words = query.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);
    return this.deferred
      .map((t) => {
        const { server, tool } = this.routes.get(t.name)!;
        const [name, about] = [`${server} ${t.name}`.toLowerCase(), t.description.toLowerCase()];
        const score = words.reduce((n, w) => n + (w === tool.toLowerCase() || w === t.name.toLowerCase() ? 20 : name.includes(w) ? 3 : about.includes(w) ? 1 : 0), 0);
        return { t, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map((x) => x.t);
  }

  has(name: string): boolean {
    return this.routes.has(name);
  }

  async call(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<{ content: string; isError: boolean }> {
    const route = this.routes.get(name)!;
    let res: any;
    try {
      res = await this.clients.get(route.server)!.callTool({ name: route.tool, arguments: input }, undefined, { signal, timeout: 600_000 });
    } catch (e) {
      if (needsLogin(e)) throw new Error(`"${route.server}" needs a login. Ask the user to run \`openw login ${route.server}\` and restart openw.`);
      throw e;
    }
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
