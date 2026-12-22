#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import * as p from '@clack/prompts';
import { Agent, Ledger, type Host, type Shared } from './agent.js';
import { VERSION, configPath, defaultAlias, loadConfig, resolveModel, updateConfig, type Config } from './config.js';
import { getAuth, openBrowser, parseCallback, setAuth } from './mcp-auth.js';
import { McpHub, collectServers, expandEnv, login, projectMcp } from './mcp.js';
import { Permissions, type Mode } from './permissions.js';
import { SessionStore } from './session.js';
import { addModel } from './setup.js';
import { findClaude } from './providers/claude-cli.js';
import { Hooks, loadPluginHooks } from './hooks.js';
import { listClaudePlugins, loadPluginAgents, loadPluginSkills, loadSkills } from './skills.js';
import { sanitize } from './ui/markdown.js';

const INSTALL = 'curl -fsSL https://raw.githubusercontent.com/luutruongtadev/openw/HEAD/install.sh | bash';

const HELP = `openw - a terminal coding assistant that lets you pick the model for each task

  openw [prompt]           open the app
  openw -p "prompt"        run once and print the answer (also reads stdin)
  openw add                add a model or provider
  openw models             list configured models
  openw default <name>     set the default model
  openw remove <name>      remove a model
  openw login [server]     log in to an MCP server
  openw logout <server>    forget that login
  openw update             install the latest version

  -m, --model <name>       model to use
  -c, --continue           resume the latest session in this directory
      --accept-edits       apply file edits in this directory without asking
      --plan               read only: no edits, no commands
      --yolo               never ask for permission (careful)
  -h, --help   -v, --version

Config: ${configPath()}`;

async function main(): Promise<void> {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      print: { type: 'boolean', short: 'p' },
      model: { type: 'string', short: 'm' },
      continue: { type: 'boolean', short: 'c' },
      'accept-edits': { type: 'boolean' },
      plan: { type: 'boolean' },
      yolo: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (o.help) return console.log(HELP);
  if (o.version) return console.log(VERSION);

  const cwd = process.cwd();
  if (!o.print && (await subcommand(positionals, cwd))) return;

  const tty = process.stdin.isTTY && process.stdout.isTTY;
  if (!o.print && !tty) throw new Error('The app needs a terminal. Use `openw -p "..."` in scripts.');
  let config = loadConfig(cwd);
  if (!defaultAlias(config)) {
    if (o.print) throw new Error('No models yet. Run `openw add` first.');
    if (!(await addModel())) return;
    config = loadConfig(cwd);
  }

  const project = projectMcp(cwd);
  if (project && !config.trustedMcp.includes(project.hash)) {
    const names = Object.keys(project.servers);
    if (o.print) console.error(`Skipping this project's .mcp.json (not trusted yet): ${names.join(', ')}. Open \`openw\` once to review it.`);
    else {
      const lines = Object.entries(project.servers).map(([n, s]) => sanitize(`${n}: ${s.url ?? [s.command, ...(s.args ?? [])].join(' ')}`));
      p.note(lines.join('\n'), 'This project wants to run these MCP servers');
      const ok = await p.confirm({ message: 'Trust and run them?', initialValue: false });
      if (ok === true) {
        updateConfig((c) => c.trustedMcp.push(project.hash));
        config.trustedMcp.push(project.hash);
      }
    }
  }

  const session = new SessionStore(cwd);
  const saved = o.continue ? session.resumeLatest() : undefined;
  if (o.continue && !saved) console.error('No earlier session in this directory. Starting a new one.');
  const alias = o.model ?? (saved && config.models[saved.alias] ? saved.alias : defaultAlias(config)!);
  // In the UI a missing key only matters once that model is used, but a wrong name is a typo to report now.
  if (o.print || !config.models[alias]) resolveModel(config, alias);

  const mode: Mode = o.yolo ? 'yolo' : o.plan ? 'plan' : o['accept-edits'] ? 'acceptEdits' : 'default';
  const mcp = new McpHub();
  const plugins = await enabledPlugins(config, cwd);
  const servers = collectServers(config, cwd, plugins);
  if (tty && !o.print && Object.keys(servers).length) process.stderr.write(`Connecting ${Object.keys(servers).length} MCP servers…\r`);
  await mcp.connect(servers, cwd);
  const skills = [...loadSkills(cwd), ...loadPluginSkills(plugins)];
  const agents = loadPluginAgents(plugins);
  const found = loadPluginHooks(plugins);
  const hooksOn = config.importClaudeHooks !== false;
  const hooks = new Hooks(hooksOn ? found.hooks : [], cwd, hooksOn ? found.skipped : [], found.pluginIds);
  const readable = [...skills.map((s) => s.pluginRoot ?? s.dir), ...agents.map((a) => a.pluginRoot)];
  const permissions = new Permissions(cwd, mode, config.permissions.allow, [...new Set(readable)]);
  if (tty && !o.print) process.stderr.write('\x1b[2K\r');
  const base = { config, cwd, skills, agents, hooks, mcp, permissions, ledger: new Ledger() };

  try {
    if (o.print) await printMode(base, session, saved, alias, positionals.join(' '));
    else {
      const [{ render }, { createElement }, { App, UiHost }] = await Promise.all([import('ink'), import('react'), import('./ui/app.js')]);
      const host = new UiHost();
      const agent = new Agent({ ...base, host });
      if (saved) agent.restore(saved);
      const app = render(
        createElement(App, { ...base, agent, host, session, alias, resumed: saved?.history.length ?? 0, initialPrompt: positionals.join(' ') || undefined }),
        { exitOnCtrlC: false },
      );
      await app.waitUntilExit();
      await agent.end('prompt_input_exit');
    }
  } finally {
    hooks.close();
    await mcp.close();
  }
}

const enabledPlugins = async (config: Config, cwd: string) =>
  config.importClaudePlugins === false ? [] : listClaudePlugins(findClaude(config.claudePath), cwd);

async function mcpLogin(target: string | undefined, cwd: string, out: boolean): Promise<void> {
  const config = loadConfig(cwd);
  const servers = Object.entries(collectServers(config, cwd, await enabledPlugins(config, cwd))).filter(([, s]) => s.url && !s.disabled);
  const loggedIn = (url: string) => !!getAuth(expandEnv(url)).tokens;
  if (!target) {
    if (!process.stdin.isTTY) throw new Error('Name a server: openw login <server>');
    if (!servers.length) throw new Error('No MCP servers that use a login.');
    const picked = await p.select({
      message: 'Log in to which MCP server?',
      options: servers.map(([value, s]) => ({ value, label: sanitize(value), hint: loggedIn(s.url!) ? 'logged in' : undefined })),
      maxItems: 12,
    });
    if (p.isCancel(picked)) return;
    target = picked;
  }
  const exact = servers.filter(([n]) => n === target);
  const found = exact.length ? exact : servers.filter(([n]) => n.split(':').at(-1) === target);
  if (found.length !== 1) {
    throw new Error(found.length ? `Several servers match: ${found.map(([n]) => n).join(', ')}` : `No MCP server named "${target}". Available: ${servers.map(([n]) => n).join(', ') || '(none)'}`);
  }
  const [name, cfg] = found[0];
  if (out) {
    setAuth(expandEnv(cfg.url!), undefined);
    return console.log(`Logged out of ${name} on this machine.`);
  }

  // Over SSH the browser cannot reach this machine, so its final address can be pasted instead.
  let rl: ReturnType<typeof createInterface> | undefined;
  try {
    const tools = await login(cfg, (url, callback) => {
      console.log(`Log in to ${name} in your browser. If it did not open, use this address:\n\n${sanitize(url.href)}\n`);
      openBrowser(url);
      if (!process.stdin.isTTY) return;
      console.log('If the browser ends on a page that does not load, paste its address here and press enter.');
      rl = createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        try {
          callback.submit(parseCallback(line.trim(), callback.state));
        } catch (e: any) {
          console.log(e.message);
        }
      });
    });
    console.log(`Connected to ${name}: ${tools} tools. Restart openw to use them.`);
  } finally {
    rl?.close();
  }
}

async function subcommand(args: string[], cwd: string): Promise<boolean> {
  const [name, target] = args;
  if (args.length === 1 && name === 'add') {
    await addModel();
    return true;
  }
  if (args.length === 1 && name === 'update') {
    if (process.platform === 'win32') throw new Error(`Update from WSL with: ${INSTALL}`);
    const { status } = spawnSync('bash', ['-c', `set -o pipefail; ${INSTALL}`], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (status !== 0) throw new Error('The update failed. Your current version is unchanged.');
    return true;
  }
  if ((name === 'login' && args.length <= 2) || (name === 'logout' && args.length === 2)) {
    await mcpLogin(target, cwd, name === 'logout');
    return true;
  }
  if (args.length === 1 && name === 'models') {
    const config = loadConfig(cwd);
    const current = defaultAlias(config);
    if (!current) console.log('No models yet. Run `openw add`.');
    for (const [a, m] of Object.entries(config.models)) {
      console.log(`${a === current ? '*' : ' '} ${a.padEnd(18)} ${m.provider}/${m.model}${m.price ? `  $${m.price.input}/$${m.price.output}` : ''}${m.description ? `  ${m.description}` : ''}`);
    }
    return true;
  }
  if (args.length === 2 && (name === 'default' || name === 'remove') && loadConfig(cwd).models[target]) {
    updateConfig((c) => {
      if (name === 'default') c.defaultModel = target;
      else {
        delete c.models[target];
        if (c.defaultModel === target) delete c.defaultModel;
      }
    });
    console.log(name === 'default' ? `Default model: ${target}` : `Removed ${target}`);
    return true;
  }
  return false;
}

async function printMode(base: Omit<Shared, 'host'>, session: SessionStore, saved: any, alias: string, question: string): Promise<void> {
  const stdin = process.stdin.isTTY ? '' : await readStdin(!!question);
  const prompt = [stdin.trim(), question].filter(Boolean).join('\n\n');
  if (!prompt) throw new Error('Missing prompt: openw -p "..."');
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const host: Host = {
    onText() {},
    onAssistant() {},
    onToolStart(call) {
      console.error(`· ${call.name} ${JSON.stringify(call.input).slice(0, 160)}`);
    },
    onToolEnd(call, r) {
      if (r.isError) console.error(`  ✗ ${call.name}: ${sanitize(r.content).slice(0, 300)}`);
    },
    onNotice: (t) => console.error(t),
    ask: async (req) => ({ allow: false, feedback: `${req.tool} needs approval, which is not possible in non-interactive mode.` }),
  };
  const agent = new Agent({ ...base, host });
  if (saved) agent.restore(saved);
  for (const s of base.hooks?.skipped ?? []) console.error(`Not running a plugin hook. ${sanitize(s)}`);
  try {
    console.log(await agent.turn(prompt, alias, controller.signal));
  } finally {
    session.save(agent.state, alias);
    await agent.end('other');
  }
}

/** Scripts often leave stdin open without writing to it; with a question already given, don't wait forever. */
function readStdin(optional: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const timer = optional ? setTimeout(() => (process.stdin.destroy(), resolve('')), 2000) : undefined;
    process.stdin
      .setEncoding('utf8')
      .on('data', (d) => {
        clearTimeout(timer);
        text += d;
      })
      .on('end', () => {
        clearTimeout(timer);
        resolve(text);
      })
      .on('error', reject);
  });
}

main().then(
  () => process.exit(),
  (e) => {
    console.error(`openw: ${e?.message ?? e}`);
    process.exit(1);
  },
);
