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
