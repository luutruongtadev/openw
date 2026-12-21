import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentState } from './agent.js';
import { home, readJson } from './config.js';

type Saved = AgentState & { id: string; cwd: string; alias: string; updated: string };

const folder = (cwd: string) => path.join(home(), 'sessions', createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 16));

export class SessionStore {
  id: string = randomUUID();
  constructor(private cwd: string) {}

  save(state: AgentState, alias: string): void {
    if (!state.history.length) return;
    const dir = folder(this.cwd);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const data: Saved = { id: this.id, cwd: this.cwd, alias, updated: new Date().toISOString(), ...state };
    const file = path.join(dir, `${this.id}.json`);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  /** Loads the most recent session of this directory and keeps writing to it. */
  resumeLatest(): Saved | undefined {
    const dir = folder(this.cwd);
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      return undefined;
    }
    const latest = files.map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    if (!latest) return undefined;
    const saved: Saved = readJson(latest);
    this.id = saved.id;
    return saved;
  }

  startNew(): void {
    this.id = randomUUID();
  }
}
