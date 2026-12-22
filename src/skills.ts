import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { home, readJson } from './config.js';
import { isInside } from './permissions.js';

export type Skill = {
  name: string;
  description: string;
  dir: string;
  file: string;
  model?: string;
  /** Set for plugin skills: the plugin's folder, whose shared files a skill may refer to. */
  pluginRoot?: string;
  /** Only the user may start it (`disable-model-invocation`). */
  manualOnly?: boolean;
};
export type Plugin = { id: string; name: string; root: string };
export type AgentDef = {
  name: string;
  description: string;
  prompt: string;
  pluginRoot: string;
  /** Tool names or patterns; undefined means every tool. */
  tools?: string[];
  disallowedTools: string[];
  model?: string;
  maxTurns?: number;
  skills: string[];
};

/** Where Claude Code lets a plugin keep files across updates. */
export const pluginData = (p: Plugin) => path.join(os.homedir(), '.claude', 'plugins', 'data', p.id.replace(/[^A-Za-z0-9_-]/g, '-'));

export function parseFrontmatter(raw: string): { meta: Record<string, any>; body: string } {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!m) return { meta: {}, body: raw };
  let meta: any;
  try {
    meta = YAML.parse(m[1]);
  } catch {
    // Unquoted colons are common in descriptions; fall back to plain "key: value" lines.
    meta = Object.fromEntries(
      m[1].split(/\r?\n/).flatMap((l) => {
        const kv = /^([\w-]+):\s*(.*)$/.exec(l);
        return kv ? [[kv[1], kv[2]]] : [];
      }),
    );
  }
  return { meta: meta && typeof meta === 'object' ? meta : {}, body: raw.slice(m[0].length) };
}

function readSkill(file: string, fallbackName: string): Skill | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const { meta, body } = parseFrontmatter(raw);
  const name = String(meta.name ?? fallbackName).trim();
  if (!name || /\s/.test(name)) return undefined;
  return {
    name,
    description: String(meta.description ?? body.trim().split('\n')[0] ?? '').replace(/\s+/g, ' ').trim(),
    dir: path.dirname(file),
    file,
    model: typeof meta.model === 'string' ? meta.model : undefined,
    manualOnly: String(meta['disable-model-invocation']) === 'true',
  };
}

/** Same folders as Claude Code, plus openw's own. Earlier folders win on name clashes. */
export function loadSkills(cwd: string): Skill[] {
  const roots = [
    path.join(cwd, '.openw', 'skills'),
    path.join(cwd, '.claude', 'skills'),
    path.join(home(), 'skills'),
    path.join(os.homedir(), '.claude', 'skills'),
  ];
  const found = new Map<string, Skill>();
  for (const root of roots) {
    let entries: string[];
    try {
      entries = fs.readdirSync(root).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const skill = readSkill(path.join(root, entry, 'SKILL.md'), entry);
      if (skill && !found.has(skill.name)) found.set(skill.name, skill);
    }
  }
  return [...found.values()];
}

/**
 * Asks Claude Code which plugins are enabled here, rather than reading its
 * private files. Plugins are optional, so any failure means "none".
 */
export function listClaudePlugins(claude: string | undefined, cwd: string): Promise<Plugin[]> {
  if (!claude) return Promise.resolve([]);
  const viaShell = claude.endsWith('.cmd');
  return new Promise((resolve) => {
    const child = execFile(
      viaShell ? `"${claude}"` : claude,
      ['plugin', 'list', '--json'],
      { cwd, timeout: 10_000, maxBuffer: 16 << 20, shell: viaShell, windowsHide: true },
      (_error, stdout) => {
        try {
          const list: any[] = JSON.parse(stdout.slice(stdout.indexOf('[')));
          resolve(
            list
              .filter((p) => p.enabled && typeof p.id === 'string' && typeof p.installPath === 'string')
              .map((p) => ({ id: p.id, name: p.id.replace(/@[^@]*$/, ''), root: p.installPath })),
          );
        } catch {
          resolve([]);
        }
      },
    );
    child.stdin?.end();
  });
}

/** Skills and commands of the given plugins, named `plugin:skill` as in Claude Code. */
export function loadPluginSkills(plugins: Plugin[]): Skill[] {
  const found = new Map<string, Skill>();
  for (const plugin of plugins) {
    let manifest: any;
    try {
      manifest = readJson(path.join(plugin.root, '.claude-plugin', 'plugin.json'));
    } catch {
      // A broken manifest only loses the custom paths.
    }
    const add = (file: string, fallback: string) => {
      const skill = readSkill(file, fallback);
      if (!skill) return;
      const name = `${plugin.name}:${skill.name}`;
      if (!found.has(name)) found.set(name, { ...skill, name, pluginRoot: plugin.root });
    };
    const list = (dir: string): string[] => {
      try {
        return fs.readdirSync(dir).sort();
      } catch {
        return [];
      }
    };
    const extra = (key: 'skills' | 'commands') =>
      [manifest?.[key] ?? []]
        .flat()
        .filter((p): p is string => typeof p === 'string')
        .map((p) => path.resolve(plugin.root, p))
        .filter((p) => isInside(plugin.root, p));

    for (const dir of [path.join(plugin.root, 'skills'), ...extra('skills')]) {
      // A custom path may be one skill or a folder of them.
      add(path.join(dir, 'SKILL.md'), path.basename(dir));
      for (const entry of list(dir)) add(path.join(dir, entry, 'SKILL.md'), entry);
    }
    for (const p of manifest?.commands ? extra('commands') : [path.join(plugin.root, 'commands')]) {
      const files = p.endsWith('.md') ? [p] : list(p).filter((f) => f.endsWith('.md')).map((f) => path.join(p, f));
      for (const f of files) add(f, path.basename(f, '.md'));
    }
  }
  return [...found.values()];
}

/** Agents of the given plugins, named `plugin:agent`, with subfolders as part of the name. */
export function loadPluginAgents(plugins: Plugin[]): AgentDef[] {
  const found = new Map<string, AgentDef>();
  for (const plugin of plugins) {
    const base = path.join(plugin.root, 'agents');
    let files: string[] = [];
    try {
      const declared = readJson(path.join(plugin.root, '.claude-plugin', 'plugin.json'))?.agents;
      files = declared
        ? [declared].flat().filter((f) => typeof f === 'string').map((f) => path.resolve(plugin.root, f))
        : (fs.readdirSync(base, { recursive: true }) as string[]).sort().map((f) => path.join(base, f));
    } catch {
      // No agents folder, or a broken manifest.
    }
    for (const file of files) {
      if (!file.endsWith('.md') || !isInside(plugin.root, file)) continue;
      let raw: string;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const { meta, body } = parseFrontmatter(raw);
      const leaf = String(meta.name ?? path.basename(file, '.md')).trim();
      if (!meta.description || !leaf || /[\s:]/.test(leaf)) continue;
      const folder = isInside(base, file) ? path.relative(base, path.dirname(file)).split(path.sep).filter(Boolean) : [];
      const name = [plugin.name, ...folder, leaf].join(':');
      if (found.has(name)) continue;
      found.set(name, {
        name,
        description: String(meta.description).replace(/\s+/g, ' ').trim(),
        prompt: body.trim().replaceAll('${CLAUDE_PLUGIN_ROOT}', () => plugin.root),
        pluginRoot: plugin.root,
        tools: meta.tools === undefined || meta.tools === null ? undefined : toolNames(meta.tools),
        disallowedTools: toolNames(meta.disallowedTools),
        model: typeof meta.model === 'string' ? meta.model : undefined,
        maxTurns: Number(meta.maxTurns) > 0 ? Number(meta.maxTurns) : undefined,
        skills: words(meta.skills),
      });
    }
  }
  return [...found.values()];
}

const words = (v: unknown): string[] => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((s) => String(s).trim()).filter(Boolean);
/** `Read, Bash(git diff:*)` -> Read, Bash. openw's own permission rules still judge each command. */
const toolNames = (v: unknown): string[] => words(Array.isArray(v) ? v.map((s) => String(s).replace(/\(.*\)/s, '')) : String(v ?? '').replace(/\([^)]*\)/g, ''));

/** Whether an agent may use a tool. `mcp__server__*` and a bare `mcp__server` cover a whole server. */
export function agentAllows(def: AgentDef | undefined, tool: string): boolean {
  if (!def) return true;
  const hit = (list: string[]) => list.some((p) => p === '*' || p === tool || (p.endsWith('*') && tool.startsWith(p.slice(0, -1))) || (p.startsWith('mcp__') && tool.startsWith(`${p}__`)));
  return !hit(def.disallowedTools) && (!def.tools || hit(def.tools));
}

/** Finds a skill or agent by full name, or by its short name when only one plugin has it. */
export function findSkill<T extends { name: string }>(skills: T[], wanted: string): T | undefined {
  const exact = skills.find((s) => s.name === wanted);
  if (exact) return exact;
  const short = skills.filter((s) => s.name.split(':').at(-1) === wanted);
  return short.length === 1 ? short[0] : undefined;
}

const LISTING_BUDGET = 12_000;

/** The list goes out with every request, so descriptions shrink as the number of skills grows. */
export function skillListing(skills: { name: string; description: string }[]): string {
  const room = Math.min(400, Math.max(60, Math.floor(LISTING_BUDGET / Math.max(skills.length, 1))));
  return skills.map((s) => `- ${s.name}: ${s.description.length > room ? `${s.description.slice(0, room - 1)}…` : s.description}`).join('\n');
}

export function renderSkill(skill: Skill, args = ''): string {
  const { body } = parseFrontmatter(fs.readFileSync(skill.file, 'utf8'));
  let text = body.trim().replaceAll('${CLAUDE_SKILL_DIR}', () => skill.dir);
  if (skill.pluginRoot) text = text.replaceAll('${CLAUDE_PLUGIN_ROOT}', () => skill.pluginRoot!);
  const hasSlot = text.includes('$ARGUMENTS');
  text = text.replaceAll('$ARGUMENTS', () => args);
  if (args && !hasSlot) text += `\n\nARGUMENTS: ${args}`;
  return `Base directory for this skill: ${skill.dir}\n\n${text}`;
}
