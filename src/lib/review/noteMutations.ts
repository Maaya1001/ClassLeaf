import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/types';
import { findMarkers, flagsFromMarkers, repairMarkers, stripAllMarkers } from '@/lib/review/markers';
import { pickUniqueSlug, slugifyTitle } from '@/lib/public/slug';
import { figurePathsForNote } from '@/lib/figures/paths';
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
  /** Public note page, e.g. /alice/dbms-class-notes/lecture-1 (null until first publish) */
  notePublicPath: string | null;
}

export interface SavedNoteState {
  title: string;
  content: string;
  status: 'draft' | 'published';
  publishedAt: string | null;
  flagCount: number;
  /** Stable public URL segment, set on first publish. */
  slug: string | null;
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
  slug: string | null;
  username: string | null;
  notebookSlug: string;
  paths: NotePaths;
}

function buildPaths(username: string | null | undefined, notebookSlug: string, noteSlug: string | null): NotePaths {
  const publicPath = username ? `/${username}/${notebookSlug}` : null;
  return {
    publicPath,
    notebookPath: `/dashboard/${notebookSlug}`,
    notePublicPath: publicPath && noteSlug ? `${publicPath}/${noteSlug}` : null,
  };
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
    .select('id, notebook_id, status, published_at, slug, notebooks(slug, owner_id)')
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

  return {
    id: note.id,
    notebookId: note.notebook_id,
    status: note.status,
    publishedAt: note.published_at,
    slug: note.slug ?? null,
    username: profile?.username ?? null,
    notebookSlug: note.notebooks.slug,
    paths: buildPaths(profile?.username, note.notebooks.slug, note.slug ?? null),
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
  const result = await writeNoteRaw(supabase, note, update);
  return result.ok ? result.saved : null;
}

const UNIQUE_VIOLATION = '23505';

async function writeNoteRaw(
  supabase: Client,
  note: OwnedNote,
  update: Database['public']['Tables']['notes']['Update']
): Promise<{ ok: true; saved: SavedNoteState } | { ok: false; code: string | null }> {
  const { data, error } = await supabase
    .from('notes')
    .update(update)
    .eq('id', note.id)
    .eq('notebook_id', note.notebookId)
    .select('title, content, status, published_at, slug')
    .maybeSingle();

  if (error || !data) {
    if (error && error.code !== UNIQUE_VIOLATION) console.error('[REVIEW] Note update failed:', error.message);
    return { ok: false, code: error?.code ?? null };
  }
  return {
    ok: true,
    saved: {
      title: data.title,
      content: data.content,
      status: data.status,
      publishedAt: data.published_at,
      flagCount: findMarkers(data.content).length,
      slug: data.slug ?? null,
    },
  };
}

/** A slug for this note that no other note in the notebook uses yet. */
async function nextFreeSlug(supabase: Client, note: OwnedNote, title: string): Promise<string> {
  const { data } = await supabase.from('notes').select('id, slug').eq('notebook_id', note.notebookId);
  const taken = (data ?? []).filter((n) => n.id !== note.id && n.slug).map((n) => n.slug as string);
  return pickUniqueSlug(slugifyTitle(title), taken);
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

  // Broken markers become real flags; a published note must never show any.
  const repaired = repairMarkers(input.content).content;
  const content = auth.note.status === 'published' ? stripAllMarkers(repaired) : repaired;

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

  // Broken markers count as unchecked words too, and are stripped like the rest.
  const content = repairMarkers(input.content).content;
  const unresolved = findMarkers(content).map((m) => m.word);
  if (unresolved.length > 0 && !input.confirmUnresolved) {
    return {
      ok: false,
      code: 'needs_confirmation',
      error: `${unresolved.length} flagged ${unresolved.length === 1 ? 'word is' : 'words are'} still unchecked.`,
      unresolved,
    };
  }

  const update: Database['public']['Tables']['notes']['Update'] = {
    title: input.title,
    content: stripAllMarkers(content),
    flags: [],
    status: 'published',
    published_at: now().toISOString(),
  };

  // The slug is set once, on first publish, and kept for good after that.
  let slug = auth.note.slug;
  let result: Awaited<ReturnType<typeof writeNoteRaw>> | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!auth.note.slug) {
      slug = await nextFreeSlug(supabase, auth.note, input.title);
      update.slug = slug;
    }
    result = await writeNoteRaw(supabase, auth.note, update);
    // Another note in this notebook took the same slug a moment ago: pick again.
    if (result.ok || result.code !== UNIQUE_VIOLATION || auth.note.slug) break;
  }
  if (!result || !result.ok) return { ok: false, code: 'failed', error: 'Couldn’t publish this note. Please try again.' };
  return {
    ok: true,
    paths: buildPaths(auth.note.username, auth.note.notebookSlug, result.saved.slug ?? slug),
    note: result.saved,
  };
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

  // Photos plus the diagram crops made from them (Phase 7).
  const paths = [
    ...(images ?? []).map((img) => img.storage_path).filter(Boolean),
    ...(await figurePathsForNote(supabase, auth.note.id)),
  ];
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
