import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Agent, Ledger } from '../dist/agent.js';
import { normalize } from '../dist/config.js';
import { McpHub } from '../dist/mcp.js';
import { Permissions } from '../dist/permissions.js';
import { Hooks, loadPluginHooks } from '../dist/hooks.js';
import { loadPluginAgents, loadPluginSkills, loadSkills } from '../dist/skills.js';

// Never touch the developer's real config or Claude Code files.
process.env.HOME = process.env.USERPROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'openw-home-'));
delete process.env.OPENW_HOME;

export const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openw-test-')));

/** Fake chat server: `replies` is a list of functions (body) => array of SSE chunks, or { status, body }. */
export async function fakeServer(replies) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ url: req.url, headers: req.headers, body });
    const reply = replies.shift();
    if (!reply) return res.writeHead(400).end(JSON.stringify({ error: { message: 'no more replies' } }));
    const out = typeof reply === 'function' ? reply(body) : reply;
    if (!Array.isArray(out)) return res.writeHead(out.status, out.headers).end(JSON.stringify(out.body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const c of out) res.write(c.type ? `event: ${c.type}\ndata: ${JSON.stringify(c)}\n\n` : `data: ${JSON.stringify(c)}\n\n`);
    res.end(out[0]?.type ? '' : 'data: [DONE]\n\n');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

export const say = (text) => [
  { choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } } },
];
export const callTool = (name, args, id = 'c1', extra = {}) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: '' }, ...extra }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, 5) } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
];

export async function setup({ config, cwd = tmp(), mode = 'default', answer = { allow: true }, servers = {}, plugins = [] }) {
  const asked = [];
  const notices = [];
  const cfg = normalize(config);
  const skills = [...loadSkills(cwd), ...loadPluginSkills(plugins)];
  const found = loadPluginHooks(plugins);
  const hooks = new Hooks(found.hooks, cwd, found.skipped, found.pluginIds);
  const mcp = new McpHub();
  await mcp.connect(servers, cwd);
  const ledger = new Ledger();
  const permissions = new Permissions(cwd, mode, cfg.permissions.allow, skills.map((s) => s.dir));
  const host = {
    onText() {}, onAssistant() {}, onToolStart() {}, onToolEnd() {},
    onNotice: (t) => notices.push(t),
    ask: async (r) => (asked.push(r), typeof answer === 'function' ? answer(r) : answer),
  };
  const agent = new Agent({ config: cfg, cwd, skills, agents: loadPluginAgents(plugins), hooks, mcp, permissions, ledger, host });
  return { agent, hooks, asked, notices, ledger, cwd, mcp, permissions, signal: new AbortController().signal };
}

export const openaiConfig = (url, extra = {}) => ({
  providers: { a: { type: 'openai', baseUrl: url, apiKey: 'k-a' }, b: { type: 'anthropic', baseUrl: url, apiKey: 'k-b' } },
  models: {
    cheap: { provider: 'a', model: 'm-cheap', price: { input: 1, output: 2, cacheRead: 0.5 }, ...extra },
    other: { provider: 'a', model: 'm-other', price: { input: 10, output: 20 } },
    claude: { provider: 'b', model: 'claude-x' },
  },
});
