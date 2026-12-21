export type Editor = { text: string; cursor: number };
export const empty: Editor = { text: '', cursor: 0 };

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Grapheme-aware moves, so "ế" or an emoji is always one step whatever its encoding. */
export function prev(text: string, cursor: number): number {
  let last = 0;
  for (const s of segmenter.segment(text.slice(0, cursor))) last = s.index;
  return cursor === 0 ? 0 : last;
}
export function next(text: string, cursor: number): number {
  if (cursor >= text.length) return text.length;
  const first = segmenter.segment(text.slice(cursor))[Symbol.iterator]().next().value!;
  return cursor + first.segment.length;
}

export function insert(e: Editor, raw: string): Editor {
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
  return { text: e.text.slice(0, e.cursor) + s + e.text.slice(e.cursor), cursor: e.cursor + s.length };
}
export function backspace(e: Editor): Editor {
  const p = prev(e.text, e.cursor);
  return { text: e.text.slice(0, p) + e.text.slice(e.cursor), cursor: p };
}

const lineStart = (e: Editor) => e.text.lastIndexOf('\n', e.cursor - 1) + 1;
const lineEnd = (e: Editor) => {
  const i = e.text.indexOf('\n', e.cursor);
  return i < 0 ? e.text.length : i;
};

export type EditKey = 'left' | 'right' | 'home' | 'end' | 'wordLeft' | 'wordRight' | 'killWord' | 'killStart' | 'killEnd' | 'up' | 'down';

export function edit(e: Editor, key: EditKey): Editor {
  const { text, cursor } = e;
  const at = (c: number): Editor => ({ text, cursor: c });
  const wordLeft = () => cursor - (/\S*\s*$/.exec(text.slice(0, cursor))?.[0].length ?? 0);
  switch (key) {
    case 'left': return at(prev(text, cursor));
    case 'right': return at(next(text, cursor));
    case 'home': return at(lineStart(e));
    case 'end': return at(lineEnd(e));
    case 'wordLeft': return at(wordLeft());
    case 'wordRight': return at(cursor + /^\s*\S*/.exec(text.slice(cursor))![0].length);
    case 'killWord': return { text: text.slice(0, wordLeft()) + text.slice(cursor), cursor: wordLeft() };
    case 'killStart': return { text: text.slice(0, lineStart(e)) + text.slice(cursor), cursor: lineStart(e) };
    case 'killEnd': return { text: text.slice(0, cursor) + text.slice(lineEnd(e)), cursor };
    case 'up': {
      const start = lineStart(e);
      if (start === 0) return e;
      const above = text.lastIndexOf('\n', start - 2) + 1;
      return at(Math.min(above + cursor - start, start - 1));
    }
    case 'down': {
      const end = lineEnd(e);
      if (end === text.length) return e;
      const below = end + 1;
      const stop = text.indexOf('\n', below);
      return at(Math.min(below + cursor - lineStart(e), stop < 0 ? text.length : stop));
    }
  }
}
