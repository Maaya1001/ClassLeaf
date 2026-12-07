import { createMarkerRegex, findMarkers } from '@/lib/review/markers';

/**
 * Remark plugin: turns "[?word?]" into <mark> elements that carry the marker's
 * offset in the stored markdown (data-flag-offset), so the review page can
 * Keep/Edit exactly that marker. Markers inside code spans/blocks stay literal;
 * a formula containing markers is flagged as a whole (see wrapFlaggedMath).
 * Rendering only; the stored markdown is untouched.
 */

interface Position {
  start?: { offset?: number };
  end?: { offset?: number };
}

interface HastLike {
  type: string;
  value?: string;
  children?: HastLike[];
}

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  position?: Position;
  data?: {
    hName?: string;
    hProperties?: Record<string, string | number>;
    hChildren?: HastLike[];
  };
}

interface Context {
  /** The text remark parsed (after prepareMath). */
  source: string;
  /** Maps an offset in `source` back to the stored markdown. */
  toOriginal: (offset: number) => number;
}

export const FLAG_MARK_TAG = 'mark';
export const FLAG_OFFSET_PROP = 'dataFlagOffset';
export const FLAG_WORD_PROP = 'dataFlagWord';
/** 1 when the flagged element is a display (block) formula. */
export const FLAG_BLOCK_PROP = 'dataFlagBlock';

const unbracket = (s: string) => s.replace(createMarkerRegex(), (_m, w: string) => w.trim());

/** Markers in this node's slice of the parsed text, with offsets in the stored markdown. */
function markersInSource(node: MdNode, ctx: Context) {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== 'number' || typeof end !== 'number') return [];
  return findMarkers(ctx.source.slice(start, end)).map((m) => ({ ...m, offset: ctx.toOriginal(m.offset + start) }));
}

function splitTextNode(node: MdNode, ctx: Context): MdNode[] | null {
  const value = node.value ?? '';
  if (!createMarkerRegex().test(value)) return null;

  const sourceMarkers = markersInSource(node, ctx);
  const parts: MdNode[] = [];
  let cursor = 0;
  let index = 0;
  const regex = createMarkerRegex();
  let match: RegExpExecArray | null;

  while ((match = regex.exec(value)) !== null) {
    const word = match[1].trim();
    if (match.index > cursor) {
      parts.push({ type: 'text', value: value.slice(cursor, match.index) });
    }
    const fromSource = sourceMarkers[index];
    // Only clickable when we can locate this exact marker in the source.
    const offset = fromSource && fromSource.word === word ? fromSource.offset : -1;
    parts.push({
      type: 'text',
      value: word,
      data: {
        hName: FLAG_MARK_TAG,
        hProperties: { [FLAG_OFFSET_PROP]: offset, [FLAG_WORD_PROP]: word },
      },
    });
    cursor = match.index + match[0].length;
    index += 1;
  }
  if (cursor < value.length) {
    parts.push({ type: 'text', value: value.slice(cursor) });
  }
  return parts;
}

function unbracketHast(nodes: HastLike[]): HastLike[] {
  return nodes.map((n) => ({
    ...n,
    ...(typeof n.value === 'string' ? { value: unbracket(n.value) } : {}),
    ...(n.children ? { children: unbracketHast(n.children) } : {}),
  }));
}

/**
 * Math (remark-math) is rendered by KaTeX, so a marker inside a formula can't be
 * a separate element. Show the formula without brackets and flag it as a whole;
 * tapping it resolves its first marker, then the next, and so on.
 */
function wrapFlaggedMath(node: MdNode, ctx: Context): MdNode | null {
  const value = node.value ?? '';
  const inValue = findMarkers(value);
  if (inValue.length === 0) return null;

  const first = markersInSource(node, ctx)[0];
  const offset = first && first.word === inValue[0].word ? first.offset : -1;

  // remark-math keeps the formula text both in value and in data.hChildren.
  const cleaned: MdNode = { ...node, value: unbracket(value) };
  if (node.data?.hChildren) {
    cleaned.data = { ...node.data, hChildren: unbracketHast(node.data.hChildren) };
  }

  return {
    type: 'flaggedMath',
    children: [cleaned],
    data: {
      hName: FLAG_MARK_TAG,
      hProperties: {
        [FLAG_OFFSET_PROP]: offset,
        [FLAG_WORD_PROP]: inValue.map((m) => m.word).join(', '),
        [FLAG_BLOCK_PROP]: node.type === 'math' ? 1 : 0,
      },
    },
  };
}

function walk(node: MdNode, ctx: Context) {
  if (!node.children) return;
  const next: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text') {
      const split = splitTextNode(child, ctx);
      if (split) {
        next.push(...split);
        continue;
      }
    } else if (child.type === 'inlineMath' || child.type === 'math') {
      const wrapped = wrapFlaggedMath(child, ctx);
      if (wrapped) {
        next.push(wrapped);
        continue;
      }
    } else {
      walk(child, ctx);
    }
    next.push(child);
  }
  node.children = next;
}

export function remarkFlagMarkers(options: { source: string; toOriginal?: (offset: number) => number }) {
  const ctx: Context = { source: options.source, toOriginal: options.toOriginal ?? ((o) => o) };
  return (tree: MdNode) => {
    walk(tree, ctx);
  };
}
