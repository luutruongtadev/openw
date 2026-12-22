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
    for (const p of [path.join(plugin.root, 'commands'), ...extra('commands')]) {
      const files = p.endsWith('.md') ? [p] : list(p).filter((f) => f.endsWith('.md')).map((f) => path.join(p, f));
      for (const f of files) add(f, path.basename(f, '.md'));
    }
  }
  return [...found.values()];
}

/** Finds a skill by full name, or by its short name when only one plugin has it. */
export function findSkill(skills: Skill[], wanted: string): Skill | undefined {
  const exact = skills.find((s) => s.name === wanted);
  if (exact) return exact;
  const short = skills.filter((s) => s.name.split(':').at(-1) === wanted);
  return short.length === 1 ? short[0] : undefined;
}

const LISTING_BUDGET = 12_000;

/** The list goes out with every request, so descriptions shrink as the number of skills grows. */
export function skillListing(skills: Skill[]): string {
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
