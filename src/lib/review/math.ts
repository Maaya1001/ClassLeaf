import { maskCode } from '@/lib/review/markers';

/**
 * Prepares note markdown for remark-math. Rendering only: never stored.
 *
 * The pipeline writes math as $…$, $$…$$, \(…\) and \[…\]; remark-math only
 * understands dollar signs and ends a formula at the first "$", including the
 * one in "\$". So this:
 *   - turns \( … \) into $ … $ and \[ … \] into $$ … $$
 *   - inside formulas, writes "\$" as "{\char36}" (KaTeX still draws a $)
 *   - treats a lone "$" as text unless it looks like math (pandoc's rule: no
 *     space just inside the dollars, no digit right after the closing one), so
 *     "$5 and $10" stays prose
 * Code spans and blocks are copied untouched.
 *
 * Lengths change, so it also returns toOriginal(), mapping an offset in the
 * prepared text back to the stored markdown; flag markers are always copied
 * verbatim, so their offsets map exactly.
 */
export interface PreparedMath {
  text: string;
  toOriginal: (offset: number) => number;
}

const DOLLAR_IN_MATH = '{\\char36}';

export function prepareMath(content: string): PreparedMath {
  if (!content.includes('$') && !content.includes('\\(') && !content.includes('\\[')) {
    return { text: content, toOriginal: (o) => o };
  }

  const masked = maskCode(content);
  const isCode = (i: number) => masked[i] !== content[i];
  let out = '';
  const origin: number[] = [];

  const emit = (s: string, from: number) => {
    for (let k = 0; k < s.length; k++) origin.push(from);
    out += s;
  };
  const copy = (start: number, end: number) => {
    for (let k = start; k < end; k++) origin.push(k);
    out += content.slice(start, end);
  };

  /** Copies formula body [start, end), rewriting \$ so it can't close the formula. */
  const copyMath = (start: number, end: number) => {
    let k = start;
    while (k < end) {
      if (content[k] === '\\' && content[k + 1] === '$') {
        emit(DOLLAR_IN_MATH, k);
        k += 2;
      } else if (content[k] === '\\' && k + 1 < end) {
        copy(k, k + 2);
        k += 2;
      } else {
        copy(k, k + 1);
        k += 1;
      }
    }
  };

  /** Index of the closing delimiter, skipping \x pairs; -1 if none. */
  const findClose = (from: number, close: string, opts: { sameLine?: boolean; noBlankLine?: boolean }) => {
    for (let k = from; k < content.length; k++) {
      if (isCode(k)) return -1;
      const ch = content[k];
      if (opts.sameLine && ch === '\n') return -1;
      if (opts.noBlankLine && ch === '\n' && /^\n[ \t]*\n/.test(content.slice(k, k + 3 + 64))) return -1;
      if (ch === '\\') {
        if (content.startsWith(close, k)) return k;
        k += 1;
        continue;
      }
      if (content.startsWith(close, k)) return k;
    }
    return -1;
  };

  /**
   * Emits a display formula. When it starts a line, remark-math reads "$$" as a
   * block fence and the rest of that line as an ignored label, so a formula like
   * "$$\begin{aligned}…\end{aligned}$$" never closes and swallows the rest of
   * the note. Put the fences on their own lines (same indentation, so formulas
   * inside list items stay in the item).
   */
  const emitDisplay = (open: number, bodyStart: number, bodyEnd: number, closeEnd: number) => {
    const lineStart = content.lastIndexOf('\n', open - 1) + 1;
    const indent = content.slice(lineStart, open);
    if (!/^[ \t]*$/.test(indent)) {
      emit('$$', open);
      copyMath(bodyStart, bodyEnd);
      emit('$$', bodyEnd);
      return;
    }
    emit('$$', open);
    if (content[bodyStart] !== '\n') emit(`\n${indent}`, bodyStart);
    copyMath(bodyStart, bodyEnd);
    const lastLine = content.slice(content.lastIndexOf('\n', bodyEnd - 1) + 1, bodyEnd);
    if (!content.slice(bodyStart, bodyEnd).includes('\n') || /\S/.test(lastLine)) emit(`\n${indent}`, bodyEnd);
    emit('$$', bodyEnd);
    const restOfLine = content.slice(closeEnd, (content.indexOf('\n', closeEnd) + 1 || content.length + 1) - 1);
    if (/\S/.test(restOfLine)) emit('\n', closeEnd);
  };

  let i = 0;
  while (i < content.length) {
    if (isCode(i)) {
      copy(i, i + 1);
      i += 1;
      continue;
    }
    const ch = content[i];
    const next = content[i + 1];

    if (ch === '\\' && (next === '(' || next === '[')) {
      const close = next === '(' ? '\\)' : '\\]';
      const end = findClose(i + 2, close, { noBlankLine: true });
      if (end !== -1) {
        if (next === '(') {
          emit('$', i);
          copyMath(i + 2, end);
          emit('$', end);
        } else {
          emitDisplay(i, i + 2, end, end + 2);
        }
        i = end + 2;
        continue;
      }
    }

    if (ch === '\\' && next !== undefined) {
      // Any other escape (including \$ and \\) is prose: copy both characters.
      copy(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === '$' && next === '$') {
      const end = findClose(i + 2, '$$', {});
      if (end !== -1) {
        emitDisplay(i, i + 2, end, end + 2);
        i = end + 2;
        continue;
      }
      emit('\\$\\$', i);
      i += 2;
      continue;
    }

    if (ch === '$') {
      const end = /\s/.test(next ?? ' ') ? -1 : findClose(i + 1, '$', { sameLine: true });
      const looksLikeMath =
        end !== -1 && !/\s/.test(content[end - 1]) && !/[0-9]/.test(content[end + 1] ?? '');
      if (looksLikeMath) {
        emit('$', i);
        copyMath(i + 1, end);
        emit('$', end);
        i = end + 1;
        continue;
      }
      emit('\\$', i);
      i += 1;
      continue;
    }

    copy(i, i + 1);
    i += 1;
  }

  origin.push(content.length);
  return {
    text: out,
    toOriginal: (offset) => (offset >= 0 && offset < origin.length ? origin[offset] : -1),
  };
}
