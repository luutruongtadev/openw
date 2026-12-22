import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { callTool, fakeServer, openaiConfig, say, setup, tmp } from './helpers.mjs';

const mcpServer = { command: process.execPath, args: [fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))] };

test('openai: tool loop, streamed arguments, usage and cost', async () => {
  const s = await fakeServer([callTool('Read', '{"file_path":"a.txt"}'), say('xong')]);
  const t = await setup({ config: openaiConfig(s.url) });
  fs.writeFileSync(path.join(t.cwd, 'a.txt'), 'xin chào');
  assert.equal(await t.agent.turn('đọc a.txt', 'cheap', t.signal), 'xong');
  const second = s.requests[1].body;
  assert.equal(second.model, 'm-cheap');
  assert.equal(s.requests[1].headers.authorization, 'Bearer k-a');
  assert.deepEqual(second.messages.at(-1), { role: 'tool', tool_call_id: 'c1', content: '1\txin chào\n' });
  assert.equal(second.messages.at(-2).tool_calls[0].function.arguments, '{"file_path":"a.txt"}');
  assert.equal(t.asked.length, 0);
  // 60 fresh input at $1, 40 cached at $0.5, 10 output at $2, per 1M tokens
  assert.ok(Math.abs(t.ledger.cost - 100e-6) < 1e-12);
  s.close();
});

test('openai: provider-specific fields are replayed only to the model that wrote them', async () => {
  const first = callTool('Glob', '{"pattern":"*"}', 'c1', { extra_content: { google: { thought_signature: 'sig' } } });
  first.unshift({ choices: [{ delta: { reasoning_content: 'hmm' } }] });
  const s = await fakeServer([first, say('1'), say('2')]);
  const t = await setup({ config: openaiConfig(s.url) });
  await t.agent.turn('x', 'cheap', t.signal);
  await t.agent.turn('y', 'other', t.signal);
  const own = s.requests[1].body.messages.find((m) => m.tool_calls);
  assert.equal(own.reasoning_content, 'hmm');
  assert.equal(own.tool_calls[0].extra_content.google.thought_signature, 'sig');
  const foreign = s.requests[2].body.messages.find((m) => m.tool_calls);
  assert.equal(foreign.reasoning_content, undefined);
  assert.equal(foreign.tool_calls[0].extra_content, undefined);
  s.close();
});

test('openai: parallel calls that all claim index 0 stay separate', async () => {
  const s = await fakeServer([
    [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'Glob', arguments: '{"pattern":"a*"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'y', function: { name: 'Glob', arguments: '{"pattern":"b*"}' } }] }, finish_reason: 'tool_calls' }] },
    ],
    say('ok'),
  ]);
  const t = await setup({ config: openaiConfig(s.url) });
  await t.agent.turn('x', 'cheap', t.signal);
  assert.deepEqual(s.requests[1].body.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ['x', 'y']);
  s.close();
});

test('bad tool calls come back to the model as errors', async () => {
  const s = await fakeServer([callTool('Read', '{"file_path":'), callTool('Read', '{}'), callTool('Nope', '{}'), say('ok')]);
  const t = await setup({ config: openaiConfig(s.url) });
  assert.equal(await t.agent.turn('x', 'cheap', t.signal), 'ok');
  const errors = s.requests[3].body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(errors[0], /not valid JSON/);
  assert.match(errors[1], /missing required parameter "file_path"/);
  assert.match(errors[2], /Unknown tool "Nope"/);
  s.close();
});

test('retries 429, reports other API errors and leaves the turn retryable', async () => {
  const s = await fakeServer([
    { status: 429, body: {}, headers: { 'retry-after': '0.01' } }, say('ok'),
    { status: 401, body: { error: { message: 'bad key' } } }, say('again'),
  ]);
  const t = await setup({ config: openaiConfig(s.url) });
  assert.equal(await t.agent.turn('x', 'cheap', t.signal), 'ok');
  await assert.rejects(t.agent.turn('y', 'cheap', t.signal), /401: bad key/);
  assert.equal(await t.agent.turn('y', 'other', t.signal), 'again');
  assert.equal(s.requests.at(-1).body.messages.filter((m) => m.content === 'y').length, 1);
  s.close();
});

test('declined tools do not run and pass on the feedback', async () => {
  const s = await fakeServer([callTool('Write', '{"file_path":"x","content":"1"}'), say('ok')]);
  const t = await setup({ config: openaiConfig(s.url), answer: { allow: false, feedback: 'dùng tên khác' } });
  await t.agent.turn('x', 'cheap', t.signal);
  assert.equal(fs.existsSync(path.join(t.cwd, 'x')), false);
  assert.match(s.requests[1].body.messages.at(-1).content, /dùng tên khác/);
  s.close();
});

test('interrupting during a tool leaves a history every API accepts', async () => {
  const s = await fakeServer([callTool('Bash', '{"command":"sleep 30"}'), say('ok')]);
  const t = await setup({ config: openaiConfig(s.url), mode: 'yolo' });
  const c = new AbortController();
  setTimeout(() => c.abort(), 300);
  const began = Date.now();
  await assert.rejects(t.agent.turn('x', 'cheap', c.signal));
  assert.ok(Date.now() - began < 5000);
  await t.agent.turn('tiếp', 'cheap', t.signal);
  assert.deepEqual(s.requests[1].body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
  s.close();
});

const anthropicReply = (blocks, stop) => [
  { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-x', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
  ...blocks.flatMap(([start, ...deltas], index) => [
    { type: 'content_block_start', index, content_block: start },
    ...deltas.map((delta) => ({ type: 'content_block_delta', index, delta })),
    { type: 'content_block_stop', index },
  ]),
  { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
];

test('anthropic: thinking blocks are replayed unchanged; other models get plain history', async () => {
  const s = await fakeServer([
    anthropicReply(
      [
        [{ type: 'thinking', thinking: '', signature: '' }, { type: 'signature_delta', signature: 'SIG' }],
        [{ type: 'tool_use', id: 'tu1', name: 'Glob', input: {} }, { type: 'input_json_delta', partial_json: '{"pattern":"*"}' }],
      ],
      'tool_use',
    ),
    anthropicReply([[{ type: 'text', text: '' }, { type: 'text_delta', text: 'chào' }]], 'end_turn'),
    say('tôi là model khác'),
    anthropicReply([[{ type: 'text', text: '' }, { type: 'text_delta', text: 'lại là tôi' }]], 'end_turn'),
  ]);
  const t = await setup({ config: openaiConfig(s.url) });
  process.env.ANTHROPIC_AUTH_TOKEN = 'must-not-leak';
  assert.equal(await t.agent.turn('x', 'claude', t.signal), 'chào');
  assert.equal(s.requests[0].headers['x-api-key'], 'k-b');
  assert.equal(s.requests[0].headers.authorization, 'Bearer k-b');
  const replay = s.requests[1].body.messages;
  assert.equal(replay[1].content[0].signature, 'SIG');
  assert.equal(replay[2].content[0].tool_use_id, 'tu1');

  await t.agent.turn('y', 'cheap', t.signal);
  assert.equal(s.requests[2].body.messages.find((m) => m.tool_calls).tool_calls[0].id, 'tu1');
  await t.agent.turn('z', 'claude', t.signal);
  // Append-only: what was sent before must be a prefix of what is sent now.
  assert.deepEqual(s.requests[3].body.messages.slice(0, replay.length), replay);
  assert.equal(s.requests[3].body.system, s.requests[0].body.system);
  s.close();
});

test('skills and MCP tools reach every backend', async () => {
  const cwd = tmp();
  fs.mkdirSync(path.join(cwd, '.claude/skills/chao'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude/skills/chao/SKILL.md'), '---\nname: chao\ndescription: Dùng khi: cần chào\n---\nNói xin chào với $ARGUMENTS');
  const s = await fakeServer([
    callTool('Skill', '{"skill":"chao","args":"An"}'), callTool('mcp__t__secret_word', '{}', 'c2'), say('ok'),
    anthropicReply([[{ type: 'text', text: '' }, { type: 'text_delta', text: 'ok' }]], 'end_turn'),
  ]);
  const t = await setup({ config: openaiConfig(s.url), cwd, servers: { t: mcpServer } });
  await t.agent.turn('x', 'cheap', t.signal);
  const results = s.requests[2].body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(results[0], /Nói xin chào với An/);
  assert.match(results[1], /mangosteen/);
  assert.deepEqual(t.asked.map((a) => a.tool), ['mcp__t__secret_word']);
  await t.agent.turn('y', 'claude', t.signal);
  assert.deepEqual(s.requests[3].body.tools.map((x) => x.name), s.requests[0].body.tools.map((x) => x.function.name));
  assert.match(s.requests[0].body.messages[0].content, /chao: Dùng khi: cần chào/);
  await t.mcp.close();
  s.close();
});

test('delegation: free to go cheaper, asks before going costlier', async () => {
  const s = await fakeServer([
    callTool('Agent', '{"description":"d","prompt":"việc nhỏ","model":"cheap"}'), say('kết quả phụ'), say('xong'),
    callTool('Agent', '{"description":"d","prompt":"việc khó","model":"other"}'), say('no'),
  ]);
  const t = await setup({ config: openaiConfig(s.url), answer: { allow: false } });
  assert.equal(await t.agent.turn('x', 'other', t.signal), 'xong');
  assert.equal(s.requests[1].body.model, 'm-cheap');
  assert.equal(s.requests[1].body.messages.length, 2);
  assert.ok(!s.requests[1].body.tools.some((x) => x.function.name === 'Agent'));
  assert.equal(s.requests[2].body.messages.at(-1).content, 'kết quả phụ');
  assert.equal(t.asked.length, 0);
  await t.agent.turn('y', 'cheap', t.signal);
  assert.equal(t.asked[0].tool, 'Agent');
  s.close();
});

test('compacts when the context is nearly full', async () => {
  const s = await fakeServer([say('dài '.repeat(1500)).slice(0, 2), say('TÓM TẮT'), say('ok')]);
  const t = await setup({ config: openaiConfig(s.url, { contextWindow: 2000 }) });
  await t.agent.turn('x', 'cheap', t.signal);
  await t.agent.turn('câu mới', 'cheap', t.signal);
  const m = s.requests[2].body.messages;
  assert.deepEqual(m.map((x) => x.role), ['system', 'user', 'assistant', 'user']);
  assert.match(m[1].content, /TÓM TẮT/);
  assert.equal(m[3].content, 'câu mới');
  s.close();
});

test('text streamed before an interruption stays in the history', async () => {
  const s = await fakeServer([say('phần đầu'), say('ok')]);
  const t = await setup({ config: openaiConfig(s.url) });
  const c = new AbortController();
  t.agent.shared.host.onText = () => c.abort();
  await assert.rejects(t.agent.turn('x', 'cheap', c.signal));
  await t.agent.turn('tiếp', 'cheap', t.signal);
  assert.match(s.requests[1].body.messages[2].content, /^phần đầu[\s\S]*Interrupted/);
  s.close();
});

test('bulky plugin tools are looked up on demand, still behind permissions', async () => {
  const s = await fakeServer([
    callTool('McpSearch', '{"query":"bulk_7"}'),
    callTool('McpCall', '{"name":"mcp__plugin_p_big__bulk_7","input":{}}', 'c2'),
    callTool('McpCall', '{"name":"Bash","input":{"command":"echo no"}}', 'c3'),
    callTool('McpCall', '{"name":"mcp__plugin_p_big__bulk_8","input":"[1]"}', 'c4'),
    say('ok'),
  ]);
  const t = await setup({ config: openaiConfig(s.url), servers: { t: mcpServer, 'p:big': { ...mcpServer, env: { BULK: '40' }, fromPlugin: true } } });
  await t.agent.turn('go', 'cheap', t.signal);
  const names = s.requests[0].body.tools.map((x) => x.function.name);
  assert.ok(names.includes('mcp__t__secret_word') && names.includes('McpSearch') && !names.some((n) => n.includes('bulk')));
  assert.ok(JSON.stringify(s.requests[0].body).length < 25_000);
  const results = s.requests.at(-1).body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(results[0], /^mcp__plugin_p_big__bulk_7\n.*Input schema/s);
  assert.equal(results[1], 'bulk 7 ran');
  assert.match(results[2], /No MCP tool named "Bash"/);
  assert.match(results[3], /must be a JSON object/);
  assert.deepEqual(t.asked.map((a) => a.tool), ['mcp__plugin_p_big__bulk_7']);
  await t.mcp.close();
  s.close();
});
