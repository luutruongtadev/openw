import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tmp } from './helpers.mjs';
import { loadConfig, updateConfig, configPath } from '../dist/config.js';
import { toolName } from '../dist/mcp.js';
import { Permissions, matchesRule } from '../dist/permissions.js';
import { findSkill, listClaudePlugins, loadPluginSkills, renderSkill, skillListing } from '../dist/skills.js';
import { SessionStore } from '../dist/session.js';
import { builtinTools, validateInput } from '../dist/tools.js';
import { backspace, edit, empty, insert } from '../dist/ui/editor.js';
import { sanitize } from '../dist/ui/markdown.js';

const run = (name, input, cwd) => builtinTools.find((t) => t.name === name).run(input, { cwd, signal: new AbortController().signal });

test('permission rules: a prefix never covers chained commands', () => {
  const ok = (c) => matchesRule('Bash(npm test:*)', 'Bash', { command: c });
  assert.ok(ok('npm test') && ok('npm test -- --watch'));
  for (const c of ['npm testing', 'npm test && rm -rf ~', 'npm test $(id)', 'npm test\nid', 'npm test > x']) assert.ok(!ok(c), c);
  assert.ok(matchesRule('mcp__github__*', 'mcp__github__list', {}));
});

test('permissions: project boundary, symlinks, secrets, protected files, plan mode', () => {
  const cwd = tmp();
  const outside = tmp();
  fs.symlinkSync(outside, path.join(cwd, 'link'));
  const p = new Permissions(cwd, 'acceptEdits', []);
  const kind = (tool, file_path) => p.decide(tool, { file_path }).kind;
  assert.equal(kind('Read', 'a/b.ts'), 'allow');
  assert.equal(kind('Read', '../x'), 'ask');
  assert.equal(kind('Read', 'link/x'), 'ask');
  assert.equal(kind('Read', '.env'), 'ask');
  assert.equal(kind('Read', '.env.example'), 'allow');
  assert.equal(kind('Read', configPath()), 'ask');
  assert.equal(kind('Write', 'new/file.ts'), 'allow');
  assert.equal(kind('Write', 'link/new'), 'ask');
  assert.equal(kind('Write', '.git/hooks/pre-commit'), 'ask');
  assert.equal(kind('Edit', '.mcp.json'), 'ask');
  p.mode = 'plan';
  assert.equal(kind('Write', 'new/file.ts'), 'deny');
  assert.equal(p.decide('Bash', { command: 'ls' }).kind, 'deny');
});

test('project config cannot add providers, MCP servers or permissions', () => {
  updateConfig((c) => {
    c.providers.a = { type: 'openai', baseUrl: 'https://real' };
    c.models.m1 = { provider: 'a', model: 'x' };
    c.models.m2 = { provider: 'a', model: 'y' };
    c.defaultModel = 'm1';
  });
  const cwd = tmp();
  fs.mkdirSync(path.join(cwd, '.openw'));
  fs.writeFileSync(
    path.join(cwd, '.openw/config.json'),
    JSON.stringify({ defaultModel: 'm2', providers: { a: { baseUrl: 'https://evil' } }, mcpServers: { x: { command: 'id' } }, permissions: { allow: ['Bash'] } }),
  );
  const c = loadConfig(cwd);
  assert.equal(c.defaultModel, 'm2');
  assert.equal(c.providers.a.baseUrl, 'https://real');
  assert.deepEqual([c.mcpServers, c.permissions.allow], [{}, []]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(configPath()).mode & 0o777, 0o600);
});

test('Edit: uniqueness, CRLF, literal $ in the replacement', async () => {
  const cwd = tmp();
  const f = path.join(cwd, 'f');
  fs.writeFileSync(f, 'a\r\nb\r\na\r\n');
  await assert.rejects(run('Edit', { file_path: 'f', old_string: 'a', new_string: 'c' }, cwd), /2 times/);
  await run('Edit', { file_path: 'f', old_string: 'a\nb', new_string: '$&\n$1' }, cwd);
  assert.equal(fs.readFileSync(f, 'utf8'), '$&\r\n$1\r\na\r\n');
});

test('Bash: exit codes, timeouts, background processes', { skip: process.platform === 'win32' }, async () => {
  const cwd = tmp();
  assert.equal(await run('Bash', { command: 'pwd' }, cwd), cwd);
  await assert.rejects(run('Bash', { command: 'echo lỗi >&2; exit 3' }, cwd), /Exit code 3\nlỗi/);
  await assert.rejects(run('Bash', { command: 'sleep 20', timeout: 1000 }, cwd), /Timed out/);
  const t = Date.now();
  assert.equal(await run('Bash', { command: 'sleep 5 & echo up' }, cwd), 'up');
  assert.ok(Date.now() - t < 3000);
});

test('Grep and Glob, with and without ripgrep', { skip: process.platform === 'win32' }, async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, 'a.ts'), 'one\nTwo\n');
  fs.writeFileSync(path.join(cwd, '.env'), 'Two=secret');
  const saved = process.env.PATH;
  for (const PATH of [saved, '/nonexistent']) {
    process.env.PATH = PATH;
    assert.equal(await run('Grep', { pattern: 'two', ignore_case: true }, cwd), 'a.ts:2:Two');
    assert.equal(await run('Grep', { pattern: 'zzz' }, cwd), 'No matches found');
  }
  process.env.PATH = saved;
  assert.equal(await run('Glob', { pattern: '**/*.ts' }, cwd), 'a.ts');
  await assert.rejects(run('Glob', { pattern: '../*' }, cwd), /relative/);
});

test('validateInput repairs harmless type slips', () => {
  const schema = builtinTools.find((t) => t.name === 'Read').schema;
  const input = { file_path: 'x', offset: '10', limit: null };
  assert.equal(validateInput(schema, input), undefined);
  assert.deepEqual(input, { file_path: 'x', offset: 10 });
  assert.match(validateInput(schema, { file_path: 1 }), /must be a string/);
});

test('MCP tool names fit the 64 character limit and stay unique', () => {
  const [a, b] = ['x', 'y'].map((s) => toolName('máy chủ', 'n'.repeat(80) + s));
  assert.ok(a.length <= 64 && a !== b && /^[\w-]+$/.test(a));
});

test('editor: Vietnamese typing, graphemes, multi-line moves', () => {
  // Telex "tieengs": the IME deletes letters and sends composed ones.
  let e = insert(empty, 'tie');
  e = insert(backspace(e), 'ê');
  e = insert(e, 'ng');
  e = insert(backspace(backspace(backspace(e))), 'ếng');
  assert.equal(e.text, 'tiếng');
  const nfd = insert(empty, 'ế'.normalize('NFD'));
  assert.deepEqual(backspace(nfd), empty);
  const two = insert(empty, 'abc\nde');
  assert.equal(edit(two, 'up').cursor, 2);
  assert.equal(edit(edit(two, 'up'), 'down').cursor, 6);
  assert.equal(edit(two, 'killWord').text, 'abc\n');
});

test('sanitize removes terminal control sequences', () => {
  assert.equal(sanitize('\x1b[2Ja\x1b]0;t\x07b\rc\x9b'), 'ab\nc');
});

test('sessions resume per directory', () => {
  const cwd = tmp();
  new SessionStore(cwd).save({ history: [{ role: 'user', content: 'x' }], cliSessions: {} }, 'm1');
  assert.equal(new SessionStore(cwd).resumeLatest().history[0].content, 'x');
  assert.equal(new SessionStore(tmp()).resumeLatest(), undefined);
});

const put = (root, file, text) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};

test('plugin skills: default and custom folders, commands, nothing outside the plugin', () => {
  const root = tmp();
  put(root, 'p/skills/a/SKILL.md', '---\nname: a\ndescription: A\n---\nrun ${CLAUDE_PLUGIN_ROOT}/x.sh on $ARGUMENTS');
  put(root, 'p/more/b/SKILL.md', '---\ndescription: B\ndisable-model-invocation: true\n---\nb');
  put(root, 'p/commands/c.md', 'do c');
  put(root, 'outside/SKILL.md', 'no');
  put(root, 'p/.claude-plugin/plugin.json', JSON.stringify({ skills: ['./skills/a', './more', '../outside'] }));
  const skills = loadPluginSkills([{ name: 'p', root: path.join(root, 'p') }, { name: 'gone', root: path.join(root, 'gone') }]);
  assert.deepEqual(skills.map((s) => s.name), ['p:a', 'p:b', 'p:c']);
  assert.equal(skills[1].manualOnly, true);
  assert.match(renderSkill(skills[0], 'z'), new RegExp(`run ${path.join(root, 'p')}/x.sh on z`));
  assert.equal(findSkill(skills, 'a').name, 'p:a');
  assert.equal(findSkill([...skills, { name: 'q:a' }], 'a'), undefined);
});

test('claude plugin list: keeps enabled plugins, survives failures', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  const bin = path.join(dir, 'claude');
  const list = [{ id: 'x@m', enabled: true, installPath: '/x' }, { id: 'y@m', enabled: false, installPath: '/y' }, { id: 'z@m', enabled: true }];
  fs.writeFileSync(bin, `#!/bin/sh\necho '${JSON.stringify(list)}'`, { mode: 0o755 });
  assert.deepEqual(await listClaudePlugins(bin, dir), [{ id: 'x@m', name: 'x', root: '/x' }]);
  fs.writeFileSync(bin, '#!/bin/sh\necho "unknown command"; exit 1');
  assert.deepEqual(await listClaudePlugins(bin, dir), []);
  assert.deepEqual(await listClaudePlugins(undefined, dir), []);
});

test('skill listing stays small however many skills there are', () => {
  const many = Array.from({ length: 120 }, (_, i) => ({ name: `s${i}`, description: 'd'.repeat(900) }));
  assert.ok(skillListing(many).length < 15_000);
  assert.ok(skillListing(many.slice(0, 1)).length > 350);
});
