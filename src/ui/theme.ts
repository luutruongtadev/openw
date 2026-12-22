import chalk from 'chalk';
import type { Mode } from '../permissions.js';

// Mid-tones that stay readable on both dark and light terminals.
export const color = { accent: '#8b7cf6', cyan: '#22a6c3', green: '#2fa36b', red: '#e0526a', amber: '#d18f1f', muted: '#7c8294' };

export const paint = Object.fromEntries(Object.entries(color).map(([k, v]) => [k, chalk.hex(v)])) as unknown as Record<keyof typeof color, (s: string) => string>;

export const MODE_STYLE: Record<Mode, { label: string; color: string }> = {
  default: { label: 'ASK', color: color.accent },
  acceptEdits: { label: 'AUTO-EDIT', color: color.green },
  plan: { label: 'PLAN', color: color.cyan },
  yolo: { label: 'YOLO', color: color.red },
};

/** Paints text with a smooth violet to cyan sweep; `shift` (0..1) moves it for animation. */
export function gradient(text: string, shift = 0): string {
  const from = [139, 124, 246];
  const to = [34, 166, 195];
  const chars = [...text];
  return chars
    .map((c, i) => {
      const t = (Math.sin((i / Math.max(chars.length, 8) + shift) * Math.PI * 2 - Math.PI / 2) + 1) / 2;
      const [r, g, b] = from.map((v, k) => Math.round(v + (to[k] - v) * t));
      return chalk.rgb(r, g, b)(c);
    })
    .join('');
}

export function meter(ratio: number, width = 8): string {
  const full = ratio < 0.005 ? 0 : Math.min(Math.ceil(ratio * width), width);
  const tone = ratio > 0.75 ? paint.red : ratio > 0.5 ? paint.amber : paint.accent;
  return tone('━'.repeat(full)) + chalk.dim('─'.repeat(width - full));
}
