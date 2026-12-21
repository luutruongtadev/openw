import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { home } from './config.js';

export type Skill = { name: string; description: string; dir: string; file: string; model?: string };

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
      const dir = path.join(root, entry);
      const file = path.join(dir, 'SKILL.md');
      let raw: string;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const { meta, body } = parseFrontmatter(raw);
      const name = String(meta.name ?? entry).trim();
      if (!name || /\s/.test(name) || found.has(name)) continue;
      const description = String(meta.description ?? body.trim().split('\n')[0] ?? '').replace(/\s+/g, ' ').trim();
      found.set(name, { name, description, dir, file, model: typeof meta.model === 'string' ? meta.model : undefined });
    }
  }
  return [...found.values()];
}

export function renderSkill(skill: Skill, args = ''): string {
  const { body } = parseFrontmatter(fs.readFileSync(skill.file, 'utf8'));
  let text = body.trim().replaceAll('${CLAUDE_SKILL_DIR}', () => skill.dir);
  const hasSlot = text.includes('$ARGUMENTS');
  text = text.replaceAll('$ARGUMENTS', () => args);
  if (args && !hasSlot) text += `\n\nARGUMENTS: ${args}`;
  return `Base directory for this skill: ${skill.dir}\n\n${text}`;
}
