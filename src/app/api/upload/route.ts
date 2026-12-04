import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { verifyCsrfOrigin } from '@/lib/security';
import { getEnv } from '@/lib/env';
import { createSupabasePageCapCounters } from '@/lib/limits';
import { handleUploadRequest } from '@/lib/upload/handleUpload';

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    console.warn('[DEBUG:UPLOAD] CSRF check failed');
    return NextResponse.json(
      { error: 'Invalid origin or CSRF check failed' },
      { status: 403 }
    );
  }

  try {
    const supabase = await createClient();
    const env = getEnv();
    return await handleUploadRequest(request, {
      supabase,
      getPageCapCounters: () => createSupabasePageCapCounters(createAdminClient()),
      maxPagesPerUserPerDay: env.maxPagesPerUserPerDay,
      globalDailyPageCap: env.globalDailyPageCap,
    });
  } catch (error) {
    console.error('[DEBUG:UPLOAD] Unhandled upload route error:', error);
    return NextResponse.json(
      { error: 'Internal server error during upload' },
      { status: 500 }
    );
  }
}
