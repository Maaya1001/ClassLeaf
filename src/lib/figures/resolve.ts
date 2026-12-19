import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/types';
import { IMAGE_SIGNED_URL_TTL_SECONDS } from '@/lib/constants/public';
import { isImageId } from '@/lib/public/image';

type Client = SupabaseClient<Database>;

export type FigureAccess = { url: string; audience: 'public' | 'owner' };

/**
 * Resolves /api/figure/[figureId] to a fresh signed URL (Phase 7).
 *
 * 1. Published note: the row is read with the cookie-less anon client, so RLS
 *    (note_figures_select_public_published) only returns it when the note is
 *    published; the note status is checked again, then the one file is
 *    signed with the service role. Same rules as /api/img.
 * 2. Draft: only the signed-in owner gets it. The row is read and the file is
 *    signed with the owner's own session, so both table RLS and the
 *    owner-folder storage policy apply.
 *
 * Anything else is null (404), including another user's draft figure.
 */
export async function resolveFigure(
  anon: Client,
  admin: Client,
  getUserClient: () => Promise<Client | null>,
  figureId: string
): Promise<FigureAccess | null> {
  if (!isImageId(figureId)) return null;

  const { data: fig } = await anon
    .from('note_figures')
    .select('id, note_id, storage_path')
    .eq('id', figureId)
    .maybeSingle();
  if (fig?.storage_path) {
    const { data: note } = await anon
      .from('notes')
      .select('id, status')
      .eq('id', fig.note_id)
      .eq('status', 'published')
      .maybeSingle();
    if (note?.status === 'published') {
      const { data: signed, error } = await admin.storage
        .from('note-images')
        .createSignedUrl(fig.storage_path, IMAGE_SIGNED_URL_TTL_SECONDS);
      if (error) console.error('[FIGURES] Could not sign figure:', error.message);
      return signed?.signedUrl ? { url: signed.signedUrl, audience: 'public' } : null;
    }
  }

  const user = await getUserClient();
  if (!user) return null;
  const { data: own } = await user
    .from('note_figures')
    .select('id, storage_path')
    .eq('id', figureId)
    .maybeSingle();
  if (!own?.storage_path) return null;
  const { data: signed, error } = await user.storage
    .from('note-images')
    .createSignedUrl(own.storage_path, IMAGE_SIGNED_URL_TTL_SECONDS);
  if (error) console.error('[FIGURES] Could not sign draft figure:', error.message);
  return signed?.signedUrl ? { url: signed.signedUrl, audience: 'owner' } : null;
}
