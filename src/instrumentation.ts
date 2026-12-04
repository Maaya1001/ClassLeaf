/**
 * Runs once when a Next.js server instance starts.
 * Validates required server environment variables so misconfiguration fails fast
 * at boot instead of on the first upload. Validation is skipped during
 * `next build` and only logs variable NAMES, never values.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  const { validateRuntimeEnv } = await import('@/lib/env');
  validateRuntimeEnv();
}
