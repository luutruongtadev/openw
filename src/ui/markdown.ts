import chalk from 'chalk';
import { paint } from './theme.js';

function inline(s: string): string {
  return s
    .split(/(`[^`\n]+`)/)
    .map((part) =>
      /^`[^`]+`$/.test(part)
        ? paint.cyan(part.slice(1, -1))
        : part
            .replace(/\*\*(?=\S)(.+?)\*\*/g, (_, t) => chalk.bold(t))
            .replace(/(^|[\s(])\*(?=\S)([^*\n]+?)\*(?=$|[\s).,;:!?])/g, (_, a, t) => a + chalk.italic(t))
            .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, t, u) => `${chalk.underline(t)} ${chalk.dim(`(${u})`)}`),
    )
    .join('');
}

/** Light Markdown rendering; anything unrecognized is shown as written. */
export function renderMarkdown(text: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of text.trim().split('\n')) {
    const f = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      if (f && f[1].startsWith(fence)) fence = undefined;
      else out.push(`${chalk.dim('┃')} ${paint.cyan(line)}`);
      continue;
    }
    if (f) {
      fence = f[1];
      const lang = line.trim().slice(f[1].length).trim();
      if (lang) out.push(chalk.dim(`┃ ${lang}`));
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) out.push(chalk.bold(paint.accent(inline(h[2]))));
    else if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) out.push(chalk.dim('─'.repeat(20)));
    else if (/^\s*>/.test(line)) out.push(chalk.dim('│ ') + chalk.italic(inline(line.replace(/^\s*>\s?/, ''))));
    else out.push(inline(line.replace(/^(\s*)[-*+]\s+/, '$1• ')));
  }
  return out.join('\n');
}

/** Terminal escape codes in model or tool output could rewrite the screen (or fake a prompt). */
export function sanitize(s: string): string {
  return s
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}
