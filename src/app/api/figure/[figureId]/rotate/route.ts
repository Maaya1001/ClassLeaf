import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { verifyCsrfOrigin } from '@/lib/security';
import { rotateFigure } from '@/lib/figures/rotate';

/**
 * POST /api/figure/[figureId]/rotate: the owner turns a cropped figure a
 * quarter turn, clockwise by default or counter-clockwise with
 * {"direction":"left"} (Phase 7). Same-origin, signed-in, owner only (RLS).
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(request: Request, { params }: { params: Promise<{ figureId: string }> }) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin or CSRF check failed' }, { status: 403 });
  }
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { figureId } = await params;
  const body = (await request.json().catch(() => ({}))) as { direction?: unknown };
  const direction = body?.direction === 'left' ? 'left' : 'right';
  const result = await rotateFigure(supabase, figureId, { direction });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ rotation: result.rotation }, { headers: { 'Cache-Control': 'no-store' } });
}
