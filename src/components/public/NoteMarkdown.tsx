import { renderNoteHtml } from '@/lib/public/renderNote';
import { FigureTurns } from '@/components/public/FigureTurns';
import { figureIdsIn } from '@/lib/figures/markdown';

/**
 * Read-only note body for the public pages (Server Component). The HTML comes
 * from renderNoteHtml: sanitized with the same allowlist as the review page,
 * and KaTeX runs with trust off, so it is safe to insert as-is.
 */
export function NoteMarkdown({ content, headingShift = 1 }: { content: string; headingShift?: 1 | 2 }) {
  return (
    <>
      <div className="note-prose" dangerouslySetInnerHTML={{ __html: renderNoteHtml(content, headingShift) }} />
      {figureIdsIn(content).length > 0 && <FigureTurns />}
    </>
  );
}
