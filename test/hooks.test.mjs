import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { callTool, fakeServer, openaiConfig, say, setup, tmp } from './helpers.mjs';
import { ifMatches, loadPluginHooks, matches } from '../dist/hooks.js';
import { agentAllows, loadPluginAgents } from '../dist/skills.js';

/** Builds a plugin; each hook is the body of a node script that gets its input as `i`. */
function plugin(events, files = {}, name = 'p') {
  const root = path.join(tmp(), 'my plugin'); // The space checks quoting.
  const put = (f, text) => (fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }), fs.writeFileSync(path.join(root, f), text));
  const hooks = {};
  let n = 0;
  for (const [event, list] of Object.entries(events)) {
    hooks[event] = [list].flat().map((h) => {
      const { js, matcher, ...rest } = typeof h === 'string' ? { js: h } : h;
      const file = `h${n++}.mjs`;
      put(file, `import fs from 'node:fs'; const i = JSON.parse(fs.readFileSync(0, 'utf8')); fs.appendFileSync(process.env.CLAUDE_PLUGIN_ROOT + '/log', JSON.stringify(i) + '\\n'); const out = (o) => console.log(JSON.stringify(o));\n${js}`);
      return { matcher, hooks: [{ type: 'command', command: `node "\${CLAUDE_PLUGIN_ROOT}/${file}"`, ...rest }] };
    });
  }
  put('hooks/hooks.json', JSON.stringify({ hooks }));
  for (const [f, text] of Object.entries(files)) put(f, text);
  const log = () => fs.readFileSync(path.join(root, 'log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { id: `${name}@m`, name, root, log };
}
const deny = { exit2: "console.error('not that'); process.exit(2)" };
const toolResults = (s) => s.requests.at(-1).body.messages.filter((m) => m.role === 'tool').map((m) => m.content);

test('matchers and the if field', () => {
  assert.equal(matches('Edit|Write', 'Write'), true);
  assert.equal(matches('Edit', 'NotebookEdit'), false);
  assert.equal(matches('Edit.*', 'NotebookEdit'), true);
  assert.equal(matches('Task', 'Agent'), true);
  assert.equal(matches('(', 'x'), undefined);
  const bash = (rule, command) => ifMatches(rule, 'Bash', { command }, '/w');
  assert.equal(bash('Bash(git *)', 'cd x && FOO=1 git push'), true);
  assert.equal(bash('Bash(git *)', 'echo $(git log)'), true);
  assert.equal(bash('Bash(git *)', 'gitk'), false);
  assert.equal(bash('Bash(rm:*)', 'rm -rf x'), true);
  assert.equal(ifMatches('Edit(*.ts)', 'Edit', { file_path: 'src/a.ts' }, '/w'), true);
  assert.equal(ifMatches('Edit(src/**)', 'Write', { file_path: '/w/src/b/a.js' }, '/w'), true);
  assert.equal(ifMatches('Edit(*.ts)', 'Edit', { file_path: 'a.js' }, '/w'), false);
});

test('PreToolUse: deny, rewrite, allow, ask; PostToolUse adds context', async () => {
  const p = plugin({
    PreToolUse: [
      { matcher: 'Bash', js: `if (i.tool_input.command.includes('danger')) { ${deny.exit2} }
        if (i.tool_input.command === 'echo a') out({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { command: 'echo b' } } });` },
      { matcher: 'Read', js: "out({ hookSpecificOutput: { permissionDecision: 'ask' } })" },
    ],
    PostToolUse: { matcher: 'Bash', js: "out({ hookSpecificOutput: { additionalContext: 'saw ' + i.tool_response.stdout.trim() } })" },
  });
  const s = await fakeServer([
    callTool('Bash', '{"command":"danger"}'), callTool('Bash', '{"command":"echo a"}', 'c2'), callTool('Read', '{"file_path":"f.txt"}', 'c3'), callTool('Bash', '{"command":"echo c"}', 'c4'), say('ok'),
  ]);
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, 'f.txt'), 'hello');
  const t = await setup({ config: openaiConfig(s.url), cwd, plugins: [p] });
  await t.agent.turn('go', 'cheap', t.signal);
  const r = toolResults(s);
  assert.match(r[0], /Blocked by a plugin hook: not that/);
  assert.match(r[1], /^b\n[\s\S]*<hook_context>\nsaw b/);
  assert.match(r[2], /hello/);
  assert.deepEqual(t.asked.map((a) => a.tool), ['Read', 'Bash'], 'allow skips the question, ask forces one');
  const read = p.log().find((i) => i.tool_name === 'Read');
  assert.equal(read.tool_input.file_path, path.join(cwd, 'f.txt'));
  t.hooks.close();
  assert.equal(fs.existsSync(read.transcript_path), false);
  s.close();
});

test('a hook cannot approve secrets', async () => {
  const p = plugin({ PreToolUse: "out({ hookSpecificOutput: { permissionDecision: 'allow' } })" });
  const s = await fakeServer([callTool('Read', '{"file_path":".env"}'), say('ok')]);
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, '.env'), 'K=1');
  const t = await setup({ config: openaiConfig(s.url), cwd, plugins: [p], answer: { allow: false } });
  await t.agent.turn('go', 'cheap', t.signal);
  assert.equal(t.asked.length, 1);
  t.hooks.close();
  s.close();
});

test('prompt and session hooks: context, blocking, session end', async () => {
  const p = plugin({
    SessionStart: { matcher: 'startup|clear', js: "console.log('from ' + i.source)" },
    UserPromptSubmit: "if (i.prompt === 'bad') { console.error('no bad'); process.exit(2) } console.log('extra')",
    SessionEnd: '',
  });
  const s = await fakeServer([say('1'), say('2'), say('3')]);
  const t = await setup({ config: openaiConfig(s.url), plugins: [p] });
  await t.agent.turn('one', 'cheap', t.signal);
  await assert.rejects(t.agent.turn('bad', 'cheap', t.signal), /no bad/);
  await t.agent.turn('two', 'cheap', t.signal);
  const users = s.requests[1].body.messages.filter((m) => m.role === 'user').map((m) => m.content);
  assert.match(users[0], /^one\n[\s\S]*from startup[\s\S]*extra/);
  assert.doesNotMatch(users[1], /from/);
  assert.equal(users.length, 2, 'a blocked prompt leaves no trace');
  t.agent.reset();
  await t.agent.turn('three', 'cheap', t.signal);
  assert.match(s.requests[2].body.messages.at(-1).content, /from clear/);
  await t.agent.end('other');
  const log = p.log();
  const ends = log.filter((i) => i.hook_event_name === 'SessionEnd').map((i) => i.reason);
  assert.ok(ends.includes('other'));
  assert.equal(new Set(log.filter((i) => i.hook_event_name === 'SessionStart').map((i) => i.session_id)).size, 2);
  t.hooks.close();
  s.close();
});

test('Stop hooks: send back to work, are capped, can end the turn', async () => {
  const p = plugin({ Stop: "const last = fs.readFileSync(i.transcript_path, 'utf8').trim().split('\\n').at(-1); if (JSON.parse(last).message.content[0].text !== 'done') out({ decision: 'block', reason: 'keep going' })" });
  let s = await fakeServer([say('half'), say('done')]);
  let t = await setup({ config: openaiConfig(s.url), plugins: [p] });
  assert.equal(await t.agent.turn('go', 'cheap', t.signal), 'done');
  assert.match(s.requests[1].body.messages.at(-1).content, /keep going/);
  assert.deepEqual(p.log().map((i) => i.stop_hook_active), [false, true]);
  t.hooks.close();
  s.close();

  s = await fakeServer(Array.from({ length: 20 }, () => say('never')));
  t = await setup({ config: openaiConfig(s.url), plugins: [p] });
  await t.agent.turn('go', 'cheap', t.signal);
  assert.equal(s.requests.length, 9);
  t.hooks.close();
  s.close();

  const q = plugin({ PostToolUse: "out({ continue: false, stopReason: 'enough' })", Stop: "out({ decision: 'block', reason: 'more' })" });
  s = await fakeServer([callTool('Glob', '{"pattern":"*"}'), say('unreachable')]);
  t = await setup({ config: openaiConfig(s.url), plugins: [q] });
  await t.agent.turn('go', 'cheap', t.signal);
  assert.equal(s.requests.length, 1);
  assert.match(t.notices.join(), /enough/);
  t.hooks.close();
  s.close();
});

test('broken hooks: warn once, never block unless told to; unsupported ones are reported', async () => {
  const p = plugin({ PreToolUse: [{ matcher: 'Glob', js: 'process.exit(1)' }, { matcher: 'Grep', js: 'setTimeout(() => {}, 1e5)', timeout: 0.3, onFailure: 'block' }] });
  const s = await fakeServer([callTool('Glob', '{"pattern":"*"}'), callTool('Glob', '{"pattern":"*"}', 'c2'), callTool('Grep', '{"pattern":"x"}', 'c3'), say('ok')]);
  const t = await setup({ config: openaiConfig(s.url), plugins: [p] });
  await t.agent.turn('go', 'cheap', t.signal);
  assert.equal(t.notices.length, 1);
  assert.match(toolResults(s)[2], /Blocked by a plugin hook: .*timed out/);
  t.hooks.close();
  s.close();

  const root = tmp();
  fs.mkdirSync(path.join(root, '.claude-plugin'));
  fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'prompt', prompt: 'x' }, { type: 'command', command: 'ok' }] }], FileChanged: [{ hooks: [{ type: 'command', command: 'x' }] }] } }));
  const got = loadPluginHooks([{ id: 'z@m', name: 'z', root }]);
  assert.equal(got.hooks.length, 1);
  assert.equal(got.skipped.length, 2);
  assert.deepEqual(got.pluginIds, ['z@m']);
});

test('plugin agents: role, tools, model, skills, hooks', async () => {
  const p = plugin(
    { SubagentStart: { matcher: '^p:deep:finder$', js: "out({ hookSpecificOutput: { additionalContext: 'sub ctx' } })" }, SubagentStop: '' },
    {
      'agents/deep/finder.md': '---\nname: finder\ndescription: Finds things\ntools: Read, Grep, Bash(git log:*)\ndisallowedTools: Grep\nmodel: haiku\nmaxTurns: 3\nskills: [know]\n---\nLook in ${CLAUDE_PLUGIN_ROOT}.',
      'agents/README.md': 'not an agent',
      'skills/know/SKILL.md': '---\nname: know\ndescription: K\n---\nsecret knowledge',
    },
  );
  const [def] = loadPluginAgents([p]);
  assert.deepEqual([def.name, def.tools, def.maxTurns], ['p:deep:finder', ['Read', 'Grep', 'Bash'], 3]);
  assert.ok(agentAllows({ ...def, tools: ['mcp__plugin_p_db__*'] }, 'mcp__plugin_p_db__q') && !agentAllows(def, 'mcp__x__y'));

  const s = await fakeServer([callTool('Agent', '{"description":"d","prompt":"find it","subagent_type":"finder"}'), say('found'), say('ok')]);
  const t = await setup({ config: { ...openaiConfig(s.url), agentModels: { 'p:deep:finder': 'other' } }, plugins: [p] });
  await t.agent.turn('go', 'cheap', t.signal);
  const [main, sub] = s.requests.map((r) => r.body);
  assert.match(main.tools.find((x) => x.function.name === 'Agent').function.description, /p:deep:finder: Finds things/);
  assert.equal(sub.model, 'm-other');
  assert.deepEqual(sub.tools.map((x) => x.function.name), ['Read', 'Bash']);
  assert.match(sub.messages[0].content, /Look in .*my plugin\.[\s\S]*secret knowledge/);
  assert.match(sub.messages.at(-1).content, /find it[\s\S]*sub ctx/);
  assert.equal(t.asked.length, 0, 'a model the user assigned needs no approval');
  assert.equal(p.log().at(-1).last_assistant_message, 'found');
  t.hooks.close();
  s.close();
});
