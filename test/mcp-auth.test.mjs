import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { tmp } from './helpers.mjs';
import { normalize } from '../dist/config.js';
import { getAuth, openBrowser, parseCallback } from '../dist/mcp-auth.js';
import { McpHub, collectServers, login, pluginServers } from '../dist/mcp.js';

/** An MCP server behind OAuth with PKCE, dynamic registration and rotating refresh tokens. */
async function oauthServer() {
  const s = { valid: new Set(), refresh: new Set(), registered: [], hits: 0, n: 0, challenge: '', openList: false };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = (status, o, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(o));
    const { pathname, searchParams: q } = new URL(req.url, s.url);
    if (pathname.startsWith('/.well-known/oauth-protected-resource')) return json(200, { resource: `${s.url}/mcp`, authorization_servers: [s.url] });
    if (pathname.startsWith('/.well-known/')) {
      return json(200, { issuer: s.url, authorization_endpoint: `${s.url}/authorize`, token_endpoint: `${s.url}/token`, registration_endpoint: `${s.url}/register`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
    }
    if (pathname === '/register') {
      const meta = JSON.parse(body);
      s.registered.push(meta);
      return json(201, { ...meta, client_id: `c${s.registered.length}` });
    }
    if (pathname === '/authorize') {
      s.challenge = q.get('code_challenge');
      return res.writeHead(302, { location: `${q.get('redirect_uri')}?code=ok&state=${q.get('state')}` }).end();
    }
    if (pathname === '/token') {
      const f = new URLSearchParams(body);
      const ok = f.get('grant_type') === 'refresh_token'
        ? s.refresh.delete(f.get('refresh_token'))
        : f.get('code') === 'ok' && createHash('sha256').update(f.get('code_verifier')).digest('base64url') === s.challenge;
      if (!ok) return json(400, { error: 'invalid_grant' });
      const n = ++s.n;
      s.valid.add(`a${n}`);
      s.refresh.add(`r${n}`);
      return json(200, { access_token: `a${n}`, refresh_token: `r${n}`, token_type: 'Bearer', expires_in: 3600 });
    }
    s.hits++;
    const anyone = s.openList && !body.includes('"tools/call"');
    if (!anyone && !s.valid.has(req.headers.authorization?.replace('Bearer ', ''))) return json(401, {}, { 'www-authenticate': `Bearer resource_metadata="${s.url}/.well-known/oauth-protected-resource"` });
    if (req.method !== 'POST') return res.writeHead(405).end();
    const m = JSON.parse(body);
    if (m.id === undefined) return res.writeHead(202).end();
    const result = m.method === 'initialize'
      ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } }
      : m.method === 'tools/list' ? { tools: [{ name: 'hello', inputSchema: { type: 'object' } }] } : { content: [{ type: 'text', text: 'hi' }] };
    json(200, { jsonrpc: '2.0', id: m.id, result });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  s.url = `http://127.0.0.1:${server.address().port}`;
  s.close = () => (server.closeAllConnections(), server.close());
  return s;
}

const connect = async (servers) => {
  const hub = new McpHub();
  await hub.connect(servers, process.cwd());
  return hub;
};

test('OAuth: login, reuse, refresh, revoked login, no repeated asking', async (t) => {
  process.env.OPENW_HOME = tmp();
  const s = await oauthServer();
  t.after(() => (s.close(), delete process.env.OPENW_HOME));
  const url = `${s.url}/mcp`;
  const cfg = { type: 'http', url, fromPlugin: true };

  let hub = await connect({ 'p:x': cfg });
  assert.equal(hub.status[0].state, 'login');
  assert.equal(s.registered.length, 0, 'starting up registers nothing');
  const { hits } = s;
  await connect({ 'p:x': cfg });
  assert.equal(s.hits, hits, 'a server known to need a login is not asked again');

  assert.equal(await login(cfg, (u) => void fetch(u)), 1);
  assert.equal(s.registered[0].client_name, 'openw');
  assert.equal(fs.statSync(path.join(process.env.OPENW_HOME, 'mcp-auth.json')).mode & 0o777, 0o600);
  hub = await connect({ 'p:x': cfg });
  assert.equal(hub.status[0].state, 'connected');
  assert.equal(hub.tools[0].name, 'mcp__plugin_p_x__hello');
  assert.equal((await hub.call(hub.tools[0].name, {}, new AbortController().signal)).content, 'hi');

  s.valid.clear();
  hub = await connect({ 'p:x': cfg });
  assert.equal(hub.status[0].state, 'connected', 'expired token is refreshed');
  assert.equal(getAuth(url).tokens.access_token, 'a2');
  assert.equal(s.registered.length, 1);

  // A login that is refused keeps the one that works.
  await assert.rejects(login(cfg, (u) => void fetch(`${u.searchParams.get('redirect_uri')}?error=access_denied&state=${u.searchParams.get('state')}`)), /refused: access_denied/);
  assert.equal(getAuth(url).tokens.access_token, 'a2');

  s.valid.clear();
  s.refresh.clear();
  hub = await connect({ 'p:x': cfg });
  assert.equal(hub.status[0].state, 'login');
});

test('OAuth callback: checks state, opens only web pages', () => {
  assert.equal(parseCallback('http://localhost:1/callback?code=c&state=s', 's'), 'c');
  assert.throws(() => parseCallback('http://localhost:1/callback?code=c&state=other', 's'), /does not belong/);
  assert.throws(() => openBrowser(new URL('file:///etc/passwd')), /Refusing/);
});

test('plugin MCP servers: sources, paths, overrides, duplicates', () => {
  const root = tmp();
  const put = (file, o) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), typeof o === 'string' ? o : JSON.stringify(o));
  };
  put('a/.mcp.json', { mcpServers: { web: { type: 'http', url: 'https://x.test/mcp' }, run: { command: '${CLAUDE_PLUGIN_ROOT}/bin', args: ['${CLAUDE_PLUGIN_DATA}'] } } });
  put('b/.claude-plugin/plugin.json', { mcpServers: { same: { url: 'https://x.test/mcp' }, own: { command: 'b' } } });
  put('c/.mcp.json', '{broken');
  put('d/.claude-plugin/plugin.json', { mcpServers: ['./m.json', '../a/.mcp.json'] });
  put('d/m.json', { flat: { command: 'd' } });
  const plugins = ['a', 'b', 'c', 'd'].map((name) => ({ id: `${name}@m`, name, root: path.join(root, name) }));
  const all = pluginServers(plugins);
  assert.deepEqual(Object.keys(all), ['a:web', 'a:run', 'b:same', 'b:own', 'd:flat']);
  assert.equal(all['a:run'].command, path.join(root, 'a', 'bin'));
  assert.match(all['a:run'].args[0], /plugins\/data\/a-m$/);

  const config = normalize({ mcpServers: { 'a:run': { disabled: true } } });
  const got = collectServers(config, root, plugins);
  assert.deepEqual(Object.keys(got).sort(), ['a:run', 'a:web', 'b:own', 'd:flat']);
  assert.equal(got['a:run'].disabled, true);
  assert.deepEqual(Object.keys(collectServers(normalize({ importClaudeMcp: false }), root, plugins)), []);
});

test('OAuth: a server that lists tools to anyone still gets a login', async (t) => {
  process.env.OPENW_HOME = tmp();
  const s = await oauthServer();
  s.openList = true;
  t.after(() => (s.close(), delete process.env.OPENW_HOME));
  const cfg = { url: `${s.url}/mcp` };
  const call = async () => {
    const hub = await connect({ x: cfg });
    assert.equal(hub.status[0].state, 'connected');
    return hub.call('mcp__x__hello', {}, new AbortController().signal);
  };
  await assert.rejects(call(), /openw login x/);
  assert.equal(await login(cfg, (u) => void fetch(u)), 1);
  assert.equal((await call()).content, 'hi');
});
