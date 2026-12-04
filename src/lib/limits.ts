import { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/types';
import { MAX_JOBS_PER_HOUR, MAX_UPLOADS_PER_DAY } from '@/lib/constants/upload';

export interface RateLimitResult {
  allowed: boolean;
  error?: string;
}

export async function checkUserUploadLimits(
  supabase: SupabaseClient<Database>,
  userId: string
): Promise<RateLimitResult> {
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  // First get the user's notebook IDs
  const { data: userNotebooks, error: nbError } = await supabase
    .from('notebooks')
    .select('id')
    .eq('owner_id', userId);

  if (nbError || !userNotebooks || userNotebooks.length === 0) {
    return { allowed: true };
  }

  const notebookIds = userNotebooks.map((nb) => nb.id);

  // Check hourly limit
  const { count: hourlyCount, error: hourlyError } = await supabase
    .from('jobs')
    .select('*', { count: 'exact', head: true })
    .in('notebook_id', notebookIds)
    .gte('created_at', oneHourAgo);

  if (!hourlyError && hourlyCount !== null && hourlyCount >= MAX_JOBS_PER_HOUR) {
    return {
      allowed: false,
      error: `Hourly processing limit reached. You can process up to ${MAX_JOBS_PER_HOUR} jobs per hour. Please wait before uploading again.`,
    };
  }

  // Check daily limit
  const { count: dailyCount, error: dailyError } = await supabase
    .from('jobs')
    .select('*', { count: 'exact', head: true })
    .in('notebook_id', notebookIds)
    .gte('created_at', oneDayAgo);

  if (!dailyError && dailyCount !== null && dailyCount >= MAX_UPLOADS_PER_DAY) {
    return {
      allowed: false,
      error: `Daily upload limit reached. You can upload up to ${MAX_UPLOADS_PER_DAY} times per day. Please try again tomorrow.`,
    };
  }

  return { allowed: true };
}

export const ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Counts pages (images) uploaded since a timestamp. Injected so tests can mock it.
 */
export interface PageCapCounters {
  countUserPagesSince(userId: string, sinceIso: string): Promise<number>;
  countGlobalPagesSince(sinceIso: string): Promise<number>;
}

/**
 * Default counters using the service-role `count_pages_uploaded_since` RPC so
 * RLS does not hide other users' images from the global count. Server-only.
 */
export function createSupabasePageCapCounters(
  admin: SupabaseClient<Database>
): PageCapCounters {
  const count = async (sinceIso: string, ownerId: string | null) => {
    const { data, error } = await admin.rpc('count_pages_uploaded_since', {
      p_since: sinceIso,
      p_owner_id: ownerId,
    });
    if (error) {
      throw new Error(`count_pages_uploaded_since failed: ${error.message}`);
    }
    return typeof data === 'number' ? data : 0;
  };

  return {
    countUserPagesSince: (userId, sinceIso) => count(sinceIso, userId),
    countGlobalPagesSince: (sinceIso) => count(sinceIso, null),
  };
}

export interface DailyPageCapParams {
  userId: string;
  incomingPages: number;
  counters: PageCapCounters;
  maxPagesPerUserPerDay: number;
  globalDailyPageCap: number;
  now?: number;
}

/**
 * Rolling 24-hour page caps, checked BEFORE any storage write or row insert.
 * - Per user: pages uploaded by this user in the last 24h + this upload <= per-user cap.
 * - Global: pages uploaded by everyone in the last 24h + this upload <= global cap.
 * Counting errors fail open (logged server-side), matching the existing limit checks.
 */
export async function checkDailyPageCaps({
  userId,
  incomingPages,
  counters,
  maxPagesPerUserPerDay,
  globalDailyPageCap,
  now = Date.now(),
}: DailyPageCapParams): Promise<RateLimitResult> {
  const sinceIso = new Date(now - ROLLING_WINDOW_MS).toISOString();

  let userPages: number;
  let globalPages: number;
  try {
    [userPages, globalPages] = await Promise.all([
      counters.countUserPagesSince(userId, sinceIso),
      counters.countGlobalPagesSince(sinceIso),
    ]);
  } catch (err) {
    console.error('[LIMITS] Daily page cap check failed; allowing upload.', err);
    return { allowed: true };
  }

  if (userPages + incomingPages > maxPagesPerUserPerDay) {
    const remaining = Math.max(0, maxPagesPerUserPerDay - userPages);
    return {
      allowed: false,
      error:
        remaining === 0
          ? `Daily page limit reached. You can process up to ${maxPagesPerUserPerDay} pages every 24 hours. Please try again tomorrow.`
          : `This upload has ${incomingPages} pages, but only ${remaining} of your ${maxPagesPerUserPerDay} daily pages are left. Remove some photos or try again tomorrow.`,
    };
  }

  if (globalPages + incomingPages > globalDailyPageCap) {
    return {
      allowed: false,
      error:
        'ClassLeaf has reached its daily processing capacity. Please try again tomorrow.',
    };
  }

  return { allowed: true };
}
