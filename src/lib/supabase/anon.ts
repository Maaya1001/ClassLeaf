import { createClient } from '@supabase/supabase-js';
import type { Database } from './types';
import { getEnv } from '@/lib/env';

/**
 * Cookie-less anon client for public reads: sees exactly what a signed-out
 * visitor may see under RLS, and keeps pages cacheable (never calls cookies()).
 */
export function createAnonClient() {
  const { supabaseUrl, supabaseAnonKey } = getEnv();
  return createClient<Database>(supabaseUrl, supabaseAnonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
