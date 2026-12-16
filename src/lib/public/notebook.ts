import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/types';
import { MAX_USERNAME_LENGTH, MIN_USERNAME_LENGTH, RESERVED_USERNAMES, USERNAME_REGEX } from '@/lib/constants/auth';
import { WORDS_PER_MINUTE } from '@/lib/constants/public';
import { repairMarkers, stripAllMarkers } from '@/lib/review/markers';
import { isValidNoteSlug } from '@/lib/public/slug';

/**
 * Read model for the public notebook pages. Kept free of Next.js imports so it
 * can be tested with a mock client; src/lib/public/cached.ts wraps it in the
 * Next.js data cache.
 *
 * It must be called with a cookie-less anon client, so RLS decides what is
 * visible exactly as for a signed-out reader: only published notes, their
 * images, and notebooks that have at least one published note. The explicit
 * status filters below repeat that rule so a misconfigured client (e.g. the
 * owner's session) can still never leak a draft.
 */

type Client = SupabaseClient<Database>;

export interface PublicImage {
  id: string;
}

export interface PublicNote {
  id: string;
  /** URL segment for /[username]/[project]/[slug]. */
  slug: string;
  title: string;
  content: string;
  publishedAt: string | null;
  updatedAt: string;
  readMinutes: number;
  images: PublicImage[];
}

export interface PublicNotebook {
  username: string;
  notebook: { id: string; slug: string; title: string; description: string | null };
  /** Oldest first, so the notebook reads like the course. */
  notes: PublicNote[];
  /** Most recent publish or edit of a published note. */
  lastUpdated: string;
}

const NOTEBOOK_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const reserved = new Set<string>(RESERVED_USERNAMES);

export function isPublicUsername(value: string): boolean {
  return (
    value.length >= MIN_USERNAME_LENGTH &&
    value.length <= MAX_USERNAME_LENGTH &&
    USERNAME_REGEX.test(value) &&
    !reserved.has(value)
  );
}

export function isPublicNotebookSlug(value: string): boolean {
  return value.length >= 2 && value.length <= 60 && NOTEBOOK_SLUG.test(value);
}

/** Cache tag shared by every cached read of one public notebook. */
export function publicNotebookTag(username: string, notebookSlug: string): string {
  return `public-notebook:${username}/${notebookSlug}`;
}

export function readMinutes(markdown: string): number {
  const words = markdown.replace(/[#>*_`$\\[\](){}|-]/g, ' ').split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / WORDS_PER_MINUTE));
}

/** Plain-text summary for link previews (no markdown, math or code). */
export function excerpt(markdown: string, max = 160): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\\\[[\s\S]*?\\\]/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_~#>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 20)).trimEnd()}…`;
}

const normalizeTitle = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const TOP_HEADING = /^[ \t]{0,3}#{1,2}[ \t]+(.+?)[ \t#]*$/;
const FENCE = /^[ \t]{0,3}(```|~~~)/;

/**
 * Transcripts repeat "# <same text as the title>" at the top of the note and
 * of every photographed page. The page already shows the title, so those
 * headings are dropped (display only; the stored note is unchanged). Other
 * headings, and anything inside code blocks, are kept.
 */
export function withoutRepeatedTitle(content: string, title: string): string {
  const wanted = normalizeTitle(title);
  if (!wanted) return content;
  const out: string[] = [];
  let inFence = false;
  let dropped = false;
  for (const line of content.split('\n')) {
    if (FENCE.test(line)) inFence = !inFence;
    const heading = inFence ? null : TOP_HEADING.exec(line.replace(/\r$/, ''));
    if (heading && normalizeTitle(heading[1]) === wanted) {
      dropped = true;
      continue;
    }
    out.push(line);
  }
  return dropped ? out.join('\n').replace(/^\s*\n/, '').replace(/\n{3,}/g, '\n\n') : content;
}

export async function fetchPublicNotebook(
  supabase: Client,
  username: string,
  notebookSlug: string
): Promise<PublicNotebook | null> {
  if (!isPublicUsername(username) || !isPublicNotebookSlug(notebookSlug)) return null;

  const { data: profile } = await supabase.from('profiles').select('id, username').eq('username', username).maybeSingle();
  if (!profile) return null;

  const { data: notebook } = await supabase
    .from('notebooks')
    .select('id, slug, title, description')
    .eq('owner_id', profile.id)
    .eq('slug', notebookSlug)
    .maybeSingle();
  if (!notebook) return null;

  const { data: notes, error } = await supabase
    .from('notes')
    .select('id, slug, title, content, status, published_at, updated_at, created_at')
    .eq('notebook_id', notebook.id)
    .eq('status', 'published')
    .order('created_at', { ascending: true });
  if (error) throw new Error(`Public notebook read failed: ${error.message}`);

  const published = (notes ?? []).filter((n) => n.status === 'published');
  if (published.length === 0) return null;

  const ids = published.map((n) => n.id);
  const { data: images } = await supabase
    .from('images')
    .select('id, note_id, order_index, quality_status')
    .in('note_id', ids)
    .order('order_index', { ascending: true });

  const imagesByNote = new Map<string, { id: string; order: number }[]>();
  for (const img of images ?? []) {
    if (!img.note_id || img.quality_status === 'rejected') continue;
    const list = imagesByNote.get(img.note_id) ?? [];
    list.push({ id: img.id, order: img.order_index });
    imagesByNote.set(img.note_id, list);
  }

  const mapped: PublicNote[] = published.map((n) => {
    // Published notes have their markers stripped already; this is a backstop.
    const content = withoutRepeatedTitle(stripAllMarkers(repairMarkers(n.content).content), n.title);
    return {
      id: n.id,
      slug: n.slug && isValidNoteSlug(n.slug) ? n.slug : n.id,
      title: n.title,
      content,
      publishedAt: n.published_at,
      updatedAt: n.updated_at,
      readMinutes: readMinutes(content),
      images: (imagesByNote.get(n.id) ?? []).sort((a, b) => a.order - b.order).map(({ id }) => ({ id })),
    };
  });

  const lastUpdated = mapped
    .map((n) => [n.updatedAt, n.publishedAt].filter(Boolean) as string[])
    .flat()
    .sort()
    .at(-1) as string;

  return {
    username: profile.username,
    notebook: { id: notebook.id, slug: notebook.slug, title: notebook.title, description: notebook.description },
    notes: mapped,
    lastUpdated,
  };
}

export function findNoteBySlug(data: PublicNotebook, slug: string): { note: PublicNote; index: number } | null {
  const index = data.notes.findIndex((n) => n.slug === slug || n.id === slug);
  return index === -1 ? null : { note: data.notes[index], index };
}
