import type { NoteFlag } from '@/lib/pipeline/verify';

/**
 * Helpers for the inline uncertainty markers the pipeline writes into drafts,
 * e.g. "the [?bromonium?] ion". A marker is identified by the character offset
 * of its opening "[?" in the raw markdown, so Keep/Edit always touch exactly
 * the marker the owner tapped, even when the same word is flagged twice.
 */

export interface FlagMarker {
  /** Offset of the opening "[?" in the raw markdown. */
  offset: number;
  /** Full marker length, including the brackets. */
  length: number;
  /** The uncertain word inside the marker, trimmed. */
  word: string;
}

// Same marker syntax as the pipeline ([?word?]), but never spanning lines.
const MARKER_SOURCE = '\\[\\?([^?\\n]+?)\\?\\]';

export function createMarkerRegex(): RegExp {
  return new RegExp(MARKER_SOURCE, 'g');
}

/**
 * Blanks out fenced code blocks and inline code spans (same length, so offsets
 * still line up). Markers inside code are shown literally, never as flags.
 */
export function maskCode(content: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  return content
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm, blank)
    .replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, blank);
}

export function findMarkers(content: string): FlagMarker[] {
  const markers: FlagMarker[] = [];
  const masked = maskCode(content);
  const regex = createMarkerRegex();
  let match: RegExpExecArray | null;
  while ((match = regex.exec(masked)) !== null) {
    const word = match[1].trim();
    if (!word) continue;
    markers.push({ offset: match.index, length: match[0].length, word });
  }
  return markers;
}

export function countMarkers(content: string): number {
  return findMarkers(content).length;
}

function markerAt(content: string, offset: number): FlagMarker | null {
  return findMarkers(content).find((m) => m.offset === offset) ?? null;
}

/** "Keep": drop the brackets, keep the word as read. Returns null if no marker starts at offset. */
export function keepMarker(content: string, offset: number): string | null {
  const marker = markerAt(content, offset);
  if (!marker) return null;
  return content.slice(0, marker.offset) + marker.word + content.slice(marker.offset + marker.length);
}

/** "Edit": replace the marker with the owner's correction. Returns null if no marker starts at offset or the word is blank. */
export function replaceMarker(content: string, offset: number, replacement: string): string | null {
  const marker = markerAt(content, offset);
  const clean = sanitizeReplacement(replacement);
  if (!marker || !clean) return null;
  return content.slice(0, marker.offset) + clean + content.slice(marker.offset + marker.length);
}

/** Converts every remaining marker to plain text (used on publish and "Resolve all"). */
export function stripAllMarkers(content: string): string {
  let out = content;
  // Right to left so earlier offsets stay valid.
  for (const m of findMarkers(content).reverse()) {
    out = out.slice(0, m.offset) + m.word + out.slice(m.offset + m.length);
  }
  return out;
}

// Broken markers the model sometimes writes instead of [?word?] (word ≤ 40 chars, one line):
//   "[?U? rest]"  opened but closed later  → "[?U?] rest"   (the stray "]" is dropped)
//   "[?U?"        never closed             → "[?U?]"
//   "[?word]"     second "?" missing       → "[?word?]"
//   "[ ?word? ]"  spaces around            → "[?word?]"
//   "[?]", "[??]" empty                     → "[?unclear?]"
const BROKEN_MARKER =
  /\[[ \t]*\?[ \t]*\?{0,1}[ \t]*\]|\[[ \t]+\?([^?\[\]\n]{1,40}?)\?[ \t]*\]|\[\?([^?\[\]\n]{1,40}?)\?[ \t]+\]|\[\?([^?\[\]\n]{1,40}?)\?(?!\])|\[\?([^?\[\]\n]{1,40})\](?!\()/g;

/**
 * Rewrites malformed uncertainty markers into the proper [?word?] form, so the
 * review page shows them as normal flags (Keep / Edit) and publishing strips
 * them like any other marker. Code spans and blocks are left alone; correct
 * markers are untouched. Returns how many were repaired.
 */
export function repairMarkers(content: string): { content: string; repaired: number } {
  if (!content.includes('[')) return { content, repaired: 0 };
  const masked = maskCode(content);
  let out = '';
  let cursor = 0;
  let repaired = 0;
  const regex = new RegExp(BROKEN_MARKER.source, 'g');
  let match: RegExpExecArray | null;

  while ((match = regex.exec(masked)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const [, spacedOpen, spacedClose, unclosed, noSecondQ] = match;
    const raw = spacedOpen ?? spacedClose ?? unclosed ?? noSecondQ;
    const word = raw === undefined ? 'unclear' : raw.trim();
    if (!word) continue;

    if (unclosed !== undefined) {
      // A "]" later on the same line with no "[" before it is this marker's
      // displaced closing bracket ("[?U? rest]"): drop it. "\]" (display math) is not.
      const lineEnd = masked.indexOf('\n', end) === -1 ? masked.length : masked.indexOf('\n', end);
      const rest = masked.slice(end, lineEnd);
      const close = rest.search(/(?<!\\)\]/);
      if (close !== -1 && !rest.slice(0, close).includes('[')) {
        const before = content.slice(end, end + close).replace(/[ \t]+$/, '');
        out += content.slice(cursor, start) + `[?${word}?]` + before;
        cursor = end + close + 1;
        repaired++;
        continue;
      }
    }

    out += content.slice(cursor, start) + `[?${word}?]`;
    cursor = end;
    repaired++;
  }

  if (repaired === 0) return { content, repaired: 0 };
  return { content: out + content.slice(cursor), repaired };
}

/** Single-line, trimmed replacement text that cannot reintroduce a marker. */
export function sanitizeReplacement(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\[\?|\?\]/g, '')
    .trim();
}

/** Rebuilds the flags column from the markers still present in the content. */
export function flagsFromMarkers(content: string): NoteFlag[] {
  return findMarkers(content).map((m) => ({
    word: m.word,
    reason: 'uncertain_extraction',
    position: {
      charIndex: m.offset,
      lineIndex: content.slice(0, m.offset).split('\n').length - 1,
    },
  }));
}

/** "4 words to check", "1 word to check", "All words checked". */
export function formatFlagCounter(count: number): string {
  if (count <= 0) return 'All words checked';
  return `${count} ${count === 1 ? 'word' : 'words'} to check`;
}
