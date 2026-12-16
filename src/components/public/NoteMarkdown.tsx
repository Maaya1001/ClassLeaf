import { renderNoteHtml } from '@/lib/public/renderNote';

/**
 * Read-only note body for the public pages (Server Component). The HTML comes
 * from renderNoteHtml: sanitized with the same allowlist as the review page,
 * and KaTeX runs with trust off, so it is safe to insert as-is.
 */
export function NoteMarkdown({ content, headingShift = 1 }: { content: string; headingShift?: 1 | 2 }) {
  return <div className="note-prose" dangerouslySetInnerHTML={{ __html: renderNoteHtml(content, headingShift) }} />;
}
