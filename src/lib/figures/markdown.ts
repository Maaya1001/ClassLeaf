/**
 * Diagram figures in note markdown (Phase 7). Pure helpers, safe on the client.
 *
 * The AI marks each drawing with [[figure:N]] (N = its index on the page). The
 * pipeline crops the drawing, stores it, and replaces the marker with an image
 * line that points at our own route:
 *
 *   ![Graph with vertices A to G](/api/figure/<uuid>)
 *
 * Only that exact relative URL is ever rendered as an image; any other image
 * in a note still shows as its alt text.
 */

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const FIGURE_SRC = new RegExp(`^/api/figure/(${UUID})$`, 'i');

export const FIGURE_MARKER = /\[\[figure:\s*(\d{1,2})\s*\]\]/gi;
/** A whole figure image line (the alt text has no brackets, see figureCaption). */
export const FIGURE_IMAGE = new RegExp(`!\\[([^\\]\\n]*)\\]\\(/api/figure/(${UUID})\\)`, 'gi');

export function figureSrc(id: string): string {
  return `/api/figure/${id}`;
}

/** The figure id if `src` is exactly /api/figure/<uuid>, else null. */
export function figureIdFromSrc(src: unknown): string | null {
  if (typeof src !== 'string') return null;
  const m = FIGURE_SRC.exec(src);
  return m ? m[1].toLowerCase() : null;
}

/** One line of plain text that can't break out of the ![alt](…) syntax. */
export function figureCaption(caption: string): string {
  const text = caption
    .replace(/[\[\]()<>`*_\\|#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
    .trim();
  return text || 'Diagram';
}

export function figureMarkdown(id: string, caption: string): string {
  return `![${figureCaption(caption)}](${figureSrc(id)})`;
}

export interface LinkedFigure {
  /** 1-based index the AI used in its [[figure:N]] marker. */
  index: number;
  id: string;
  caption: string;
}

/**
 * Replaces [[figure:N]] markers with image lines. A figure the AI listed but
 * never placed goes at the end of the page; a marker with no saved figure (a
 * box that was too small, say) is removed.
 */
export function linkFigureMarkers(markdown: string, figures: LinkedFigure[]): string {
  const byIndex = new Map(figures.map((f) => [f.index, f]));
  const placed = new Set<number>();
  let out = markdown.replace(FIGURE_MARKER, (_m, n: string) => {
    const fig = byIndex.get(Number(n));
    if (!fig || placed.has(fig.index)) return '';
    placed.add(fig.index);
    return `\n\n${figureMarkdown(fig.id, fig.caption)}\n\n`;
  });
  const missing = figures.filter((f) => !placed.has(f.index)).sort((a, b) => a.index - b.index);
  if (missing.length) out = `${out.trimEnd()}\n\n${missing.map((f) => figureMarkdown(f.id, f.caption)).join('\n\n')}`;
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Text with figure lines and markers removed, for word comparison and scoring. */
export function stripFigures(markdown: string): string {
  return markdown.replace(FIGURE_IMAGE, ' ').replace(FIGURE_MARKER, ' ');
}

/** Ids of the figures a note links, in order. */
export function figureIdsIn(markdown: string): string[] {
  return [...markdown.matchAll(FIGURE_IMAGE)].map((m) => m[2].toLowerCase());
}

/** Removes one figure's image line from a note (review page "Remove figure"). */
export function removeFigure(markdown: string, id: string): string {
  return markdown
    .replace(FIGURE_IMAGE, (whole, _alt: string, figId: string) => (figId.toLowerCase() === id.toLowerCase() ? '' : whole))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
