import { createAnonClient } from '@/lib/supabase/anon';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { resolveFigure } from '@/lib/figures/resolve';
import { IMAGE_REDIRECT_MAX_AGE_SECONDS, PUBLIC_PAGES_NOINDEX } from '@/lib/constants/public';

/**
 * GET /api/figure/[figureId] → 302 to a freshly signed URL for a diagram
 * cropped from a page photo (Phase 7), or 404.
 *
 * Notes link figures here (never to a signed URL), so cached public pages
 * stay valid. Published notes: anyone. Drafts: only the signed-in owner.
 */
export const dynamic = 'force-dynamic';

const robots: Record<string, string> = PUBLIC_PAGES_NOINDEX ? { 'X-Robots-Tag': 'noindex, nofollow' } : {};

async function ownerClient() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user ? supabase : null;
}

export async function GET(_request: Request, { params }: { params: Promise<{ figureId: string }> }) {
  const { figureId } = await params;
  let access: Awaited<ReturnType<typeof resolveFigure>> = null;
  try {
    access = await resolveFigure(createAnonClient(), createAdminClient(), ownerClient, figureId);
  } catch (err) {
    console.error('[FIGURES] Figure route failed:', err instanceof Error ? err.message : err);
    return new Response('Figure unavailable', { status: 503, headers: { 'Cache-Control': 'no-store', ...robots } });
  }

  if (!access) {
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store', ...robots } });
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: access.url,
      // A draft figure is never cached; a published one only briefly, in the
      // browser ("private"), well inside the signed URL's lifetime.
      'Cache-Control': access.audience === 'owner' ? 'private, no-store' : `private, max-age=${IMAGE_REDIRECT_MAX_AGE_SECONDS}`,
      'Referrer-Policy': 'no-referrer',
      ...robots,
    },
  });
}
