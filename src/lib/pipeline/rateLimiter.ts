import { createAdminClient } from '@/lib/supabase/admin';

export interface GeminiCallPacer {
  /** Resolves when the caller may start its Gemini request; returns ms waited. */
  waitForSlot(): Promise<number>;
}

/**
 * Per-process pacer ensuring a minimum interval (ms) between the START of
 * consecutive calls made through it.
 */
export function createJobCallPacer(
  minIntervalMs: number,
  waitFn: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowFn: () => number = () => Date.now()
): GeminiCallPacer {
  // Reserve slots synchronously so concurrent callers in the same process queue up
  // instead of all observing the same "last call" timestamp.
  let nextSlotMs: number | null = null;

  return {
    async waitForSlot(): Promise<number> {
      const now = nowFn();
      const slot = nextSlotMs === null || minIntervalMs <= 0 ? now : Math.max(now, nextSlotMs);
      nextSlotMs = slot + Math.max(minIntervalMs, 0);

      const waitedMs = slot - now;
      if (waitedMs > 0) {
        await waitFn(waitedMs);
      }
      return waitedMs;
    },
  };
}

/** Claims the next shared slot and returns how many ms to wait before calling. */
export type ClaimSlotFn = (minIntervalMs: number) => Promise<number>;

/**
 * Default slot claimer backed by the Supabase `claim_gemini_slot` RPC, which
 * atomically advances a single shared "next slot" timestamp. Works across all
 * server instances. Service-role only.
 */
export const claimSlotViaSupabase: ClaimSlotFn = async (minIntervalMs) => {
  const admin = createAdminClient();
  const { data, error } = await admin.rpc('claim_gemini_slot', {
    p_min_interval_ms: minIntervalMs,
  });
  if (error) {
    throw new Error(`claim_gemini_slot failed: ${error.message}`);
  }
  return typeof data === 'number' && Number.isFinite(data) ? Math.max(0, data) : 0;
};

// Process-wide fallback pacers, keyed by interval, shared across all jobs in this instance.
const processWidePacers = new Map<number, GeminiCallPacer>();

export function getProcessWidePacer(minIntervalMs: number): GeminiCallPacer {
  let pacer = processWidePacers.get(minIntervalMs);
  if (!pacer) {
    pacer = createJobCallPacer(minIntervalMs);
    processWidePacers.set(minIntervalMs, pacer);
  }
  return pacer;
}

export interface SharedPacerOptions {
  claimSlot?: ClaimSlotFn;
  fallbackPacer?: GeminiCallPacer;
  waitFn?: (ms: number) => Promise<void>;
  logger?: Pick<Console, 'warn'>;
}

/**
 * Cross-job shared Gemini pacer. Every Gemini call start, from any job, user, or
 * server instance, is spaced at least `minIntervalMs` apart via the shared
 * Supabase slot. If the shared limiter is unreachable (e.g. migration not yet
 * applied), falls back to a process-wide in-memory pacer so calls are still paced.
 */
export function createSharedGeminiPacer(
  minIntervalMs: number,
  options: SharedPacerOptions = {}
): GeminiCallPacer {
  const claimSlot = options.claimSlot ?? claimSlotViaSupabase;
  const fallbackPacer = options.fallbackPacer ?? getProcessWidePacer(minIntervalMs);
  const waitFn =
    options.waitFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const logger = options.logger ?? console;

  return {
    async waitForSlot(): Promise<number> {
      if (minIntervalMs <= 0) return 0;

      let waitMs: number;
      try {
        waitMs = await claimSlot(minIntervalMs);
      } catch (err) {
        logger.warn(
          '[RATE-LIMIT] Shared Gemini limiter unavailable; using process-wide pacer instead.',
          err instanceof Error ? err.message : err
        );
        return fallbackPacer.waitForSlot();
      }

      if (waitMs > 0) {
        await waitFn(waitMs);
      }
      return waitMs;
    },
  };
}
