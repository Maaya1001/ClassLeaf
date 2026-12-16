import { notFound, redirect } from 'next/navigation';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { repairMarkers } from '@/lib/review/markers';
import { NoteReviewWorkspace, type ReviewPhoto } from '@/components/review/NoteReviewWorkspace';
// Formula styles for FlaggedMarkdown (KaTeX). Imported here so tests can render the component in Node.
import 'katex/dist/katex.min.css';

interface ReviewPageProps {
  params: Promise<{ notebook: string; note: string }>;
}

/** Signed photo links are owner-only and short-lived; reloading the page issues new ones. */
const PHOTO_URL_TTL_SECONDS = 10 * 60;

export const metadata = {
  title: 'Review note — ClassLeaf',
};

export default async function NoteReviewPage({ params }: ReviewPageProps) {
  const { notebook: notebookSlug, note: noteId } = await params;

  // Non-UUID ids can't be notes; answer exactly like a missing note.
  if (!z.string().uuid().safeParse(noteId).success) {
    notFound();
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect(`/login?redirectTo=${encodeURIComponent(`/dashboard/${notebookSlug}/${noteId}`)}`);
  }

  // Ownership: the notebook must belong to the signed-in user, and the note must
  // live in it. Published notes are world-readable under RLS, so this check is
  // what keeps other users out of the editor.
  const { data: notebook } = await supabase
    .from('notebooks')
    .select('id, slug, title')
    .eq('slug', notebookSlug)
    .eq('owner_id', user.id)
    .maybeSingle();

  if (!notebook) {
    notFound();
  }

  const { data: note } = await supabase
    .from('notes')
    .select('id, title, content, status, created_at, published_at')
    .eq('id', noteId)
    .eq('notebook_id', notebook.id)
    .maybeSingle();

  if (!note) {
    notFound();
  }

  const [{ data: images }, { data: profile }, { data: latestJob }] = await Promise.all([
    supabase
      .from('images')
      .select('id, storage_path, order_index')
      .eq('note_id', note.id)
      .order('order_index', { ascending: true }),
    supabase.from('profiles').select('username').eq('id', user.id).maybeSingle(),
    supabase
      .from('jobs')
      .select('failed_pages')
      .eq('note_id', note.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  // Signed URLs are created with the user's own session, so storage RLS
  // (owner folder only) applies on top of the checks above.
  const paths = (images ?? []).map((img) => img.storage_path).filter(Boolean);
  const signedByPath = new Map<string, string>();
  if (paths.length > 0) {
    const { data: signed, error: signError } = await supabase.storage
      .from('note-images')
      .createSignedUrls(paths, PHOTO_URL_TTL_SECONDS);
    if (signError) {
      console.warn('[REVIEW] Could not sign photo URLs:', signError.message);
    }
    for (const item of signed ?? []) {
      if (item.path && item.signedUrl) signedByPath.set(item.path, item.signedUrl);
    }
  }

  const photos: ReviewPhoto[] = (images ?? []).map((img, idx) => ({
    id: img.id,
    page: idx + 1,
    url: signedByPath.get(img.storage_path) ?? null,
  }));

  const failedPages = (Array.isArray(latestJob?.failed_pages) ? latestJob.failed_pages : [])
    .filter((p): p is number => typeof p === 'number')
    .sort((a, b) => a - b);

  return (
    <NoteReviewWorkspace
      noteId={note.id}
      notebookSlug={notebook.slug}
      notebookTitle={notebook.title}
      username={profile?.username ?? null}
      initialTitle={note.title}
      // Older drafts may hold broken markers ("[?U? x]"): show them as real flags.
      initialContent={repairMarkers(note.content ?? '').content}
      initialStatus={note.status}
      createdAt={note.created_at}
      photos={photos}
      failedPages={failedPages}
    />
  );
}
