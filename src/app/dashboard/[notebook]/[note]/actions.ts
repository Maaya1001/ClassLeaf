'use server';

import { revalidatePath } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import {
  deleteNote,
  publishNote,
  saveNote,
  unpublishNote,
  type MutationResult,
  type NotePaths,
} from '@/lib/review/noteMutations';

/*
 * Server actions for the review page. Next.js only accepts these as POST with a
 * matching Origin (built-in CSRF check); each one re-checks the session with
 * supabase.auth.getUser() and ownership inside noteMutations.
 */

function revalidateNotePaths(paths: NotePaths, noteId: string) {
  if (paths.publicPath) revalidatePath(paths.publicPath);
  revalidatePath(paths.notebookPath);
  revalidatePath(`${paths.notebookPath}/${noteId}`);
  revalidatePath('/dashboard');
}

function noteIdOf(input: unknown): string {
  const id = (input as { noteId?: unknown } | null)?.noteId;
  return typeof id === 'string' ? id : '';
}

export async function saveNoteAction(input: unknown) {
  const result = await saveNote(await createClient(), input);
  if (result.ok) {
    // Edits to a published note change the public page too.
    if (result.note.status === 'published' && result.paths.publicPath) revalidatePath(result.paths.publicPath);
    revalidatePath(result.paths.notebookPath);
  }
  return result;
}

export async function publishNoteAction(input: unknown) {
  const result = await publishNote(await createClient(), input);
  if (result.ok) revalidateNotePaths(result.paths, noteIdOf(input));
  return result;
}

export async function unpublishNoteAction(input: unknown) {
  const result = await unpublishNote(await createClient(), input);
  if (result.ok) revalidateNotePaths(result.paths, noteIdOf(input));
  return result;
}

export async function deleteNoteAction(input: unknown): Promise<MutationResult> {
  const result = await deleteNote(await createClient(), input);
  if (result.ok) revalidateNotePaths(result.paths, noteIdOf(input));
  return result;
}
