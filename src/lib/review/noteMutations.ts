import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/types';
import { findMarkers, flagsFromMarkers, stripAllMarkers } from '@/lib/review/markers';
import {
  firstIssue,
  noteIdSchema,
  publishNoteSchema,
  saveNoteSchema,
} from '@/lib/validations/note';

/**
 * Owner-only note mutations used by the review page's server actions.
 * Kept free of Next.js imports so they can be tested with a mock client.
 *
 * Authorization is checked twice: here (the parent notebook's owner_id must be
 * the signed-in user, because published notes are readable by anyone under RLS)
 * and again by the notes_owner_all RLS policy on every write.
 */

type Client = SupabaseClient<Database>;

export const NOT_FOUND_MESSAGE = 'This note couldn’t be found.';
export const SIGNED_OUT_MESSAGE = 'Your session has ended. Please sign in again.';

export interface NotePaths {
  /** Public notebook page, e.g. /alice/dbms-class-notes */
  publicPath: string | null;
  /** Owner's notebook page, e.g. /dashboard/dbms-class-notes */
  notebookPath: string;
}

export interface SavedNoteState {
  title: string;
  content: string;
  status: 'draft' | 'published';
  publishedAt: string | null;
  flagCount: number;
}

export type MutationResult<T = object> =
  | ({ ok: true; paths: NotePaths } & T)
  | { ok: false; code: 'unauthenticated' | 'not_found' | 'invalid' | 'failed'; error: string }
  | { ok: false; code: 'needs_confirmation'; error: string; unresolved: string[] };

interface OwnedNote {
  id: string;
  notebookId: string;
  status: 'draft' | 'published';
  publishedAt: string | null;
  paths: NotePaths;
}

async function requireUserId(supabase: Client): Promise<string | null> {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user?.id ?? null;
}

async function loadOwnedNote(supabase: Client, userId: string, noteId: string): Promise<OwnedNote | null> {
  const { data: note, error } = await supabase
    .from('notes')
    .select('id, notebook_id, status, published_at, notebooks(slug, owner_id)')
    .eq('id', noteId)
    .maybeSingle();

  if (error || !note || !note.notebooks || note.notebooks.owner_id !== userId) {
    return null;
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('username')
    .eq('id', userId)
    .maybeSingle();

  const slug = note.notebooks.slug;
  return {
    id: note.id,
    notebookId: note.notebook_id,
    status: note.status,
    publishedAt: note.published_at,
    paths: {
      publicPath: profile?.username ? `/${profile.username}/${slug}` : null,
      notebookPath: `/dashboard/${slug}`,
    },
  };
}

async function authorize(
  supabase: Client,
  noteId: string
): Promise<{ ok: true; note: OwnedNote } | { ok: false; code: 'unauthenticated' | 'not_found'; error: string }> {
  const userId = await requireUserId(supabase);
  if (!userId) return { ok: false, code: 'unauthenticated', error: SIGNED_OUT_MESSAGE };
  const note = await loadOwnedNote(supabase, userId, noteId);
  // Same answer for "doesn't exist" and "not yours", so ids can't be probed.
  if (!note) return { ok: false, code: 'not_found', error: NOT_FOUND_MESSAGE };
  return { ok: true, note };
}

async function writeNote(
  supabase: Client,
  note: OwnedNote,
  update: Database['public']['Tables']['notes']['Update']
): Promise<SavedNoteState | null> {
  const { data, error } = await supabase
    .from('notes')
    .update(update)
    .eq('id', note.id)
    .eq('notebook_id', note.notebookId)
    .select('title, content, status, published_at')
    .maybeSingle();

  if (error || !data) {
    if (error) console.error('[REVIEW] Note update failed:', error.message);
    return null;
  }
  return {
    title: data.title,
    content: data.content,
    status: data.status,
    publishedAt: data.published_at,
    flagCount: findMarkers(data.content).length,
  };
}

export async function saveNote(
  supabase: Client,
  rawInput: unknown
): Promise<MutationResult<{ note: SavedNoteState }>> {
  const parsed = saveNoteSchema.safeParse(rawInput);
  if (!parsed.success) return { ok: false, code: 'invalid', error: firstIssue(parsed.error) };
  const input = parsed.data;

  const auth = await authorize(supabase, input.noteId);
  if (!auth.ok) return auth;

  // A published note must never show [?word?] markers to readers.
  const content = auth.note.status === 'published' ? stripAllMarkers(input.content) : input.content;

  const saved = await writeNote(supabase, auth.note, {
    title: input.title,
    content,
    flags: flagsFromMarkers(content) as unknown as Database['public']['Tables']['notes']['Update']['flags'],
  });
  if (!saved) return { ok: false, code: 'failed', error: 'Couldn’t save your changes. Please try again.' };
  return { ok: true, paths: auth.note.paths, note: saved };
}

export async function publishNote(
  supabase: Client,
  rawInput: unknown,
  now: () => Date = () => new Date()
): Promise<MutationResult<{ note: SavedNoteState }>> {
  const parsed = publishNoteSchema.safeParse(rawInput);
  if (!parsed.success) return { ok: false, code: 'invalid', error: firstIssue(parsed.error) };
  const input = parsed.data;

  const auth = await authorize(supabase, input.noteId);
  if (!auth.ok) return auth;

  const unresolved = findMarkers(input.content).map((m) => m.word);
  if (unresolved.length > 0 && !input.confirmUnresolved) {
    return {
      ok: false,
      code: 'needs_confirmation',
      error: `${unresolved.length} flagged ${unresolved.length === 1 ? 'word is' : 'words are'} still unchecked.`,
      unresolved,
    };
  }

  const saved = await writeNote(supabase, auth.note, {
    title: input.title,
    content: stripAllMarkers(input.content),
    flags: [],
    status: 'published',
    published_at: now().toISOString(),
  });
  if (!saved) return { ok: false, code: 'failed', error: 'Couldn’t publish this note. Please try again.' };
  return { ok: true, paths: auth.note.paths, note: saved };
}

export async function unpublishNote(
  supabase: Client,
  rawInput: unknown
): Promise<MutationResult<{ note: SavedNoteState }>> {
  const parsed = noteIdSchema.safeParse(rawInput);
  if (!parsed.success) return { ok: false, code: 'invalid', error: firstIssue(parsed.error) };

  const auth = await authorize(supabase, parsed.data.noteId);
  if (!auth.ok) return auth;

  const saved = await writeNote(supabase, auth.note, { status: 'draft', published_at: null });
  if (!saved) return { ok: false, code: 'failed', error: 'Couldn’t unpublish this note. Please try again.' };
  return { ok: true, paths: auth.note.paths, note: saved };
}

export async function deleteNote(supabase: Client, rawInput: unknown): Promise<MutationResult> {
  const parsed = noteIdSchema.safeParse(rawInput);
  if (!parsed.success) return { ok: false, code: 'invalid', error: firstIssue(parsed.error) };

  const auth = await authorize(supabase, parsed.data.noteId);
  if (!auth.ok) return auth;

  const { data: images } = await supabase
    .from('images')
    .select('storage_path')
    .eq('note_id', auth.note.id);

  const paths = (images ?? []).map((img) => img.storage_path).filter(Boolean);
  if (paths.length > 0) {
    const { error: storageError } = await supabase.storage.from('note-images').remove(paths);
    if (storageError) console.warn('[REVIEW] Photo cleanup warning:', storageError.message);
  }

  // Images and jobs rows go with the note (on delete cascade).
  const { error } = await supabase
    .from('notes')
    .delete()
    .eq('id', auth.note.id)
    .eq('notebook_id', auth.note.notebookId);

  if (error) {
    console.error('[REVIEW] Note delete failed:', error.message);
    return { ok: false, code: 'failed', error: 'Couldn’t delete this note. Please try again.' };
  }
  return { ok: true, paths: auth.note.paths };
}
