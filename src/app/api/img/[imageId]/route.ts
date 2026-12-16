import { createAnonClient } from '@/lib/supabase/anon';
import { createAdminClient } from '@/lib/supabase/admin';
import { resolvePublicImage } from '@/lib/public/image';
import { IMAGE_REDIRECT_MAX_AGE_SECONDS, PUBLIC_PAGES_NOINDEX } from '@/lib/constants/public';

/**
 * GET /api/img/[imageId] → 302 to a freshly signed URL for a photo of a
 * published note, or 404. Public pages link here so their cached HTML never
 * holds a signed URL that could expire.
 */
export const dynamic = 'force-dynamic';

const robots: Record<string, string> = PUBLIC_PAGES_NOINDEX ? { 'X-Robots-Tag': 'noindex, nofollow' } : {};

export async function GET(_request: Request, { params }: { params: Promise<{ imageId: string }> }) {
  const { imageId } = await params;
  let url: string | null = null;
  try {
    url = await resolvePublicImage(createAnonClient(), createAdminClient(), imageId);
  } catch (err) {
    console.error('[PUBLIC] Image route failed:', err instanceof Error ? err.message : err);
    return new Response('Image unavailable', { status: 503, headers: { 'Cache-Control': 'no-store', ...robots } });
  }

  if (!url) {
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store', ...robots } });
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: url,
      // Browser-only, and well inside the signed URL's lifetime. "private" so a
      // shared cache can't keep serving the photo after the note is unpublished.
      'Cache-Control': `private, max-age=${IMAGE_REDIRECT_MAX_AGE_SECONDS}`,
      'Referrer-Policy': 'no-referrer',
      ...robots,
    },
  });
}
