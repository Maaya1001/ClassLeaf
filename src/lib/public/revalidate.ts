import 'server-only';
import { revalidatePath, revalidateTag } from 'next/cache';
import type { NotePaths } from '@/lib/review/noteMutations';
import { publicNotebookTag } from '@/lib/public/notebook';

/**
 * Regenerates a public notebook after a published / unpublished / edited /
 * deleted note. Expires the cached data (tag) and the cached pages under
 * /[username]/[project] (notebook page, every note page, the OG image).
 *
 * { expire: 0 } instead of the stale-while-revalidate 'max' profile: after an
 * unpublish or delete the very next visitor must not get the old page.
 */
export function revalidatePublicNotebook(paths: NotePaths) {
  if (!paths.publicPath) return;
  const [, username, notebookSlug] = paths.publicPath.split('/');
  if (username && notebookSlug) revalidateTag(publicNotebookTag(username, notebookSlug), { expire: 0 });
  revalidatePath(paths.publicPath, 'layout');
  if (paths.notePublicPath) revalidatePath(paths.notePublicPath);
}
