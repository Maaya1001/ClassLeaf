import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/types';
import { IMAGE_SIGNED_URL_TTL_SECONDS } from '@/lib/constants/public';

/**
 * Resolves /api/img/[imageId] to a fresh signed storage URL, or null (404).
 *
 * Pages never contain signed URLs (they expire, and pages are cached for much
 * longer); they point here instead, and every request signs a new one.
 *
 * Authorization: the image row is read with the cookie-less anon client, so
 * RLS (images_select_public_published) only returns it when its note is
 * published; the note status is then checked explicitly as well. Only after
 * that is the private bucket signed with the service role, for that one path.
 */

type Client = SupabaseClient<Database>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isImageId(value: string): boolean {
  return UUID.test(value);
}

export async function resolvePublicImage(
  anon: Client,
  admin: Client,
  imageId: string
): Promise<string | null> {
  if (!isImageId(imageId)) return null;

  const { data: image } = await anon
    .from('images')
    .select('id, note_id, storage_path, quality_status')
    .eq('id', imageId)
    .maybeSingle();
  if (!image || !image.note_id || !image.storage_path || image.quality_status === 'rejected') return null;

  const { data: note } = await anon
    .from('notes')
    .select('id, status')
    .eq('id', image.note_id)
    .eq('status', 'published')
    .maybeSingle();
  if (!note || note.status !== 'published') return null;

  const { data: signed, error } = await admin.storage
    .from('note-images')
    .createSignedUrl(image.storage_path, IMAGE_SIGNED_URL_TTL_SECONDS);
  if (error || !signed?.signedUrl) {
    if (error) console.error('[PUBLIC] Could not sign image:', error.message);
    return null;
  }
  return signed.signedUrl;
}
