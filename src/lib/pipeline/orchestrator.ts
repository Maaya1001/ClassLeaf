import { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Database, Json } from '@/lib/supabase/types';
import { getEnv } from '@/lib/env';
import { preprocessImage } from '@/lib/pipeline/preprocess';
import { assessImageQuality } from '@/lib/pipeline/qualityGate';
import { extractText, extractedLineSchema, ExtractedLine } from '@/lib/pipeline/extract';
import { cleanAndStructure } from '@/lib/pipeline/clean';
import { extractAndCleanPage, type PageFigure } from '@/lib/pipeline/combined';
import { storePageFigures } from '@/lib/figures/store';
import { linkFigureMarkers } from '@/lib/figures/markdown';
import { verifyAndFlag } from '@/lib/pipeline/verify';
import { repairMarkers } from '@/lib/review/markers';
import {
  createJobCallPacer,
  createSharedGeminiPacer,
  type GeminiCallPacer,
} from '@/lib/pipeline/rateLimiter';

// Re-exported for existing callers (eval script, tests).
export { createJobCallPacer };

/** Stop starting new pages after this much wall time (route maxDuration is 180s). */
export const PROCESS_TIME_BUDGET_MS = 155_000;
/** In-flight Gemini calls and retries never run past this point. */
export const PROCESS_HARD_LIMIT_MS = 170_000;
/** A job/page left 'processing' longer than this is treated as abandoned (crashed run). */
export const STALE_LOCK_MS = 190_000;
/** A failed page is retried on resume until it has been attempted this many times. */
export const MAX_PAGE_ATTEMPTS = 2;
/** Minimum time a Gemini call must have before the hard limit to be worth starting. */
const MIN_CALL_WINDOW_MS = 5_000;

type JobPageRow = Database['public']['Tables']['job_pages']['Row'];
type JobUpdate = Database['public']['Tables']['jobs']['Update'];

export interface PipelineDeps {
  extractText?: typeof extractText;
  cleanAndStructure?: typeof cleanAndStructure;
  extractAndCleanPage?: typeof extractAndCleanPage;
  preprocessImage?: typeof preprocessImage;
  assessImageQuality?: typeof assessImageQuality;
  storePageFigures?: typeof storePageFigures;
  pacer?: GeminiCallPacer;
  now?: () => number;
  pipelineMode?: 'separate' | 'combined';
  fallbackModel?: string;
  retryBaseDelayMs?: number;
  callTimeoutMs?: number;
}

export interface PipelineJobParams {
  jobId: string;
  noteId: string;
  supabase: SupabaseClient<Database>;
  /** Wall-clock start of the request (defaults to now). */
  startedAtMs?: number;
  timeBudgetMs?: number;
  hardLimitMs?: number;
  deps?: PipelineDeps;
}

export type PipelineRunStatus = 'draft_ready' | 'failed' | 'resumable' | 'in_progress';

export interface PipelineResult {
  success: boolean;
  status: PipelineRunStatus;
  jobId: string;
  noteId: string;
  error?: string;
  technicalError?: string;
  flagsCount?: number;
  failedPages?: number[];
  pagesDone?: number;
  pagesTotal?: number;
}

export interface JobLogEntry {
  stage: string;
  timestamp: string;
  durationMs?: number;
  message: string;
  technicalError?: string;
}

/**
 * Stored in job_pages.result for every finished page.
 */
export const pageResultSchema = z.object({
  mode: z.enum(['separate', 'combined']),
  model: z.string(),
  raw_lines: z.array(extractedLineSchema),
  markdown: z.string(),
  uncertain_words: z.array(z.string()),
  /** Diagram figures cropped from this page (Phase 7); markdown links them. */
  figures: z.array(z.object({ id: z.string(), caption: z.string() })).optional(),
});

export type PageResultPayload = z.infer<typeof pageResultSchema>;

/**
 * Thrown when the request's time budget is exhausted before a Gemini call or
 * retry could safely run. Never retried and never sent to the fallback model;
 * the page is returned to 'queued' so the job can resume.
 */
export class TimeBudgetExceededError extends Error {
  constructor(operationName: string) {
    super(`Time budget exhausted before ${operationName} could complete`);
    this.name = 'TimeBudgetExceededError';
  }
}

export function isTimeBudgetError(err: unknown): err is TimeBudgetExceededError {
  return (
    err instanceof TimeBudgetExceededError ||
    (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'TimeBudgetExceededError')
  );
}

/**
 * Maps a technical error message to plain-language copy that is safe to show users.
 */
export function toFriendlyErrorMessage(technicalError: string): string {
  const lowerTech = technicalError.toLowerCase();
  if (lowerTech.includes('timeout')) {
    return 'The AI model took too long to respond. Please try again in a few moments.';
  }
  if (lowerTech.includes('rate limit')) {
    return 'Processing capacity is temporarily high. Please wait a moment before trying again.';
  }
  if (
    lowerTech.includes('invalid api key') ||
    lowerTech.includes('not configured on the server')
  ) {
    return 'AI transcription service configuration issue. Please contact support.';
  }
  return 'An unexpected error occurred while analyzing notes. Please try again.';
}

/**
 * Timeout wrapper for async operations
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  operationName: string
): Promise<T> {
  let timeoutId: NodeJS.Timeout;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`Timeout: ${operationName} exceeded ${timeoutMs}ms limit.`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId!);
  }
}

/**
 * Helper to extract exact rate limit delay requested by the AI provider (in milliseconds)
 */
export function extractRateLimitDelayMs(errorText: string): number | null {
  if (!errorText) return null;

  // Match "Please try again in 12.3675s" or "Please retry in 12.3s"
  const secMatch = errorText.match(/(?:try again|retry) in ([\d\.]+)s/i);
  if (secMatch && secMatch[1]) {
    const seconds = parseFloat(secMatch[1]);
    if (!isNaN(seconds)) {
      // Add 1.5s safety margin to guarantee the window is open
      return Math.ceil((seconds + 1.5) * 1000);
    }
  }

  // Match "Please try again in 1m20s"
  const minSecMatch = errorText.match(/try again in (?:(\d+)m)?([\d\.]+)s/i);
  if (minSecMatch) {
    const mins = minSecMatch[1] ? parseInt(minSecMatch[1], 10) : 0;
    const secs = minSecMatch[2] ? parseFloat(minSecMatch[2]) : 0;
    return Math.ceil((mins * 60 + secs + 1.5) * 1000);
  }

  // Check Retry-After: XXs header
  const retryAfterMatch = errorText.match(/retry-after:\s*([\d\.]+)/i);
  if (retryAfterMatch && retryAfterMatch[1]) {
    const seconds = parseFloat(retryAfterMatch[1]);
    if (!isNaN(seconds)) {
      return Math.ceil((seconds + 1.5) * 1000);
    }
  }

  // Fallback for general rate limit errors without explicit time
  const lower = errorText.toLowerCase();
  if (lower.includes('rate limit') || lower.includes('resource_exhausted')) {
    return 14000;
  }

  return null;
}

/**
 * Extracts HTTP status code from an error object or message (e.g. "(HTTP 404)").
 */
export function extractHttpStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null) {
    const record = err as Record<string, unknown>;
    if (typeof record.status === 'number') return record.status;
    if (typeof record.statusCode === 'number') return record.statusCode;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/\bHTTP\s+(\d{3})\b/i);
  if (match?.[1]) {
    return parseInt(match[1], 10);
  }
  return undefined;
}


function isPermanentError(err: unknown): boolean {
  if (isTimeBudgetError(err)) return true;
  const status = extractHttpStatus(err);
  if (status === 400 || status === 401 || status === 403 || status === 404) {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes('invalid api key') || msg.includes('not configured on the server');
}

function shouldTryFallbackModel(err: unknown): boolean {
  if (isTimeBudgetError(err)) return false;
  const status = extractHttpStatus(err);
  if (status === 400 || status === 401 || status === 403) {
    return false;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes('invalid api key') || msg.includes('not configured on the server')) {
    return false;
  }
  return true;
}

function formatFallbackLogMessage(
  prefix: string,
  model: string,
  primaryError: unknown
): string {
  const status = extractHttpStatus(primaryError);
  if (status === 404) {
    return `${prefix}: primary model unavailable (HTTP 404), trying fallback model (${model}) once...`;
  }
  return `${prefix}: primary model retries exhausted, trying fallback model (${model}) once...`;
}


/**
 * Retry helper with smart rate-limit detection, fail-fast on permanent errors,
 * and exponential backoff for AI API calls. When `deadlineMs` is set, a retry
 * whose backoff would end past the deadline is abandoned with TimeBudgetExceededError.
 */
export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  maxRetries: number = 3,
  baseDelayMs: number = 1500,
  onRetry?: (nextAttempt: number, delayMs: number, reason: string) => Promise<void> | void,
  deadlineMs?: number
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (isTimeBudgetError(err)) {
        throw err;
      }
      if (isPermanentError(err)) {
        const status = extractHttpStatus(err);
        if (status === 401 || status === 403) {
          console.error(
            `[DEBUG:PIPELINE] Server configuration/authentication error (HTTP ${status}): aborting retries.`
          );
        } else {
          console.warn(
            `[DEBUG:PIPELINE] Non-retryable client error (${status ? `HTTP ${status}` : 'permanent'}): stopping retries.`
          );
        }
        throw err;
      }

      if (attempt <= maxRetries) {
        const errText = err instanceof Error ? err.message : String(err);
        const rateLimitDelay = extractRateLimitDelayMs(errText);
        const isRateLimit = Boolean(rateLimitDelay);
        const delay = rateLimitDelay ?? baseDelayMs * Math.pow(2, attempt - 1);

        if (deadlineMs !== undefined && Date.now() + delay + MIN_CALL_WINDOW_MS > deadlineMs) {
          console.warn(
            `[DEBUG:PIPELINE] retryWithBackoff: retry in ${Math.round(delay / 1000)}s would exceed the request time budget. Deferring to resume.`
          );
          throw new TimeBudgetExceededError('retry');
        }

        const reason = isRateLimit
          ? `Rate limit reached. Automatically waiting ${Math.round(delay / 1000)}s for capacity to replenish...`
          : `Transient error (${errText.slice(0, 80)}...). Retrying in ${(delay / 1000).toFixed(1)}s...`;

        console.log(`[DEBUG:PIPELINE] retryWithBackoff: attempt ${attempt} failed. ${reason}`);

        if (onRetry) {
          try {
            await onRetry(attempt + 1, delay, reason);
          } catch {
            // Non-blocking notification error
          }
        }

        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  throw lastError;
}

/**
 * Executes a Gemini pipeline stage with retryWithBackoff; if retries are exhausted
 * (or HTTP 404 is returned for the primary model), tries the exact same request ONCE
 * on the configured fallback model. HTTP 400/401/403 do not retry and do not use fallback.
 *
 * `beforeCall` runs before EVERY attempt (used for shared rate pacing). When
 * `deadlineMs` is set, each attempt's timeout is capped to the remaining time and
 * no attempt starts with less than MIN_CALL_WINDOW_MS left.
 */
export async function executeWithRetryAndFallback<T>(
  runCall: (modelOverride?: string) => Promise<T>,
  timeoutMs: number,
  operationName: string,
  fallbackModel?: string,
  onRetry?: (nextAttempt: number, delayMs: number, reason: string) => Promise<void> | void,
  onFallback?: (model: string, primaryError: unknown) => Promise<void> | void,
  maxRetries: number = 3,
  baseDelayMs: number = 2000,
  beforeCall?: () => Promise<unknown>,
  deadlineMs?: number
): Promise<T> {
  const executeSingleAttempt = async (modelOverride?: string): Promise<T> => {
    if (beforeCall) {
      await beforeCall();
    }
    let effectiveTimeoutMs = timeoutMs;
    if (deadlineMs !== undefined) {
      const remaining = deadlineMs - Date.now();
      if (remaining < MIN_CALL_WINDOW_MS) {
        throw new TimeBudgetExceededError(operationName);
      }
      effectiveTimeoutMs = Math.min(timeoutMs, remaining);
    }
    const label = modelOverride ? `${operationName} (fallback ${modelOverride})` : operationName;
    return await withTimeout(runCall(modelOverride), effectiveTimeoutMs, label);
  };

  try {
    return await retryWithBackoff(
      async () => executeSingleAttempt(),
      maxRetries,
      baseDelayMs,
      onRetry,
      deadlineMs
    );
  } catch (primaryErr) {
    if (!fallbackModel || !shouldTryFallbackModel(primaryErr)) {
      throw primaryErr;
    }
    const status = extractHttpStatus(primaryErr);
    if (status === 404) {
      console.warn(
        `[DEBUG:PIPELINE] ${operationName} returned HTTP 404 on primary model. Switching straight to fallback model ${fallbackModel}...`
      );
    } else {
      console.warn(
        `[DEBUG:PIPELINE] ${operationName} exhausted retries. Trying once on fallback model ${fallbackModel}...`,
        primaryErr
      );
    }
    if (onFallback) {
      try {
        await onFallback(fallbackModel, primaryErr);
      } catch {
        // Non-blocking log callback
      }
    }
    return await executeSingleAttempt(fallbackModel);
  }
}

/**
 * Stage 6: Pipeline Orchestrator (per-page, incremental, resumable)
 *
 * 1. Preprocess + Quality Gate: every page is checked once, up front, before any
 *    Gemini call (a bad photo fails the job with the existing retake message).
 * 2. One job_pages row per image (ordered by images.order_index) is created on first run.
 * 3. Pages are processed sequentially in page_index order. Each page is claimed with
 *    an optimistic status+attempts update so concurrent runs never process the same
 *    page twice. Its result is persisted (status 'done') BEFORE the next page starts.
 *    A page that still fails after retries/fallback is marked 'failed' and the loop continues.
 * 4. If the request time budget runs out, the loop exits cleanly: unstarted pages stay
 *    'queued' and the job is left resumable (status 'queued').
 * 5. When no queued/processing pages remain, done pages are assembled in order,
 *    verified (Stage 5), and saved to the draft note.
 */
export async function runPipelineJob({
  jobId,
  noteId,
  supabase,
  startedAtMs,
  timeBudgetMs = PROCESS_TIME_BUDGET_MS,
  hardLimitMs = PROCESS_HARD_LIMIT_MS,
  deps = {},
}: PipelineJobParams): Promise<PipelineResult> {
  const now = deps.now ?? (() => Date.now());
  const startedAt = startedAtMs ?? now();
  const softDeadline = startedAt + timeBudgetMs;
  const hardDeadline = startedAt + hardLimitMs;

  const env = getEnv();
  const pipelineMode = deps.pipelineMode ?? env.pipelineMode;
  const fallbackModel = deps.fallbackModel ?? env.geminiFallbackModel;
  const retryBaseDelayMs = deps.retryBaseDelayMs ?? 2000;
  const callTimeoutMs = deps.callTimeoutMs ?? 45000;
  const runExtractText = deps.extractText ?? extractText;
  const runCleanAndStructure = deps.cleanAndStructure ?? cleanAndStructure;
  const runExtractAndCleanPage = deps.extractAndCleanPage ?? extractAndCleanPage;
  const runPreprocessImage = deps.preprocessImage ?? preprocessImage;
  const runAssessImageQuality = deps.assessImageQuality ?? assessImageQuality;
  const runStorePageFigures = deps.storePageFigures ?? storePageFigures;
  const pacer = deps.pacer ?? createSharedGeminiPacer(env.geminiMinIntervalMs);
  const waitForGeminiSlot = () => pacer.waitForSlot();

  const isStale = (updatedAt: string | null | undefined) => {
    const ts = updatedAt ? Date.parse(updatedAt) : NaN;
    return Number.isFinite(ts) && now() - ts > STALE_LOCK_MS;
  };

  const logs: JobLogEntry[] = [];

  const updateJob = async (fields: JobUpdate) => {
    await supabase
      .from('jobs')
      .update({
        ...fields,
        log: logs as unknown as Json,
        updated_at: new Date().toISOString(),
      })
      .eq('id', jobId);
  };

  const appendAndSyncLog = async (
    stage: string,
    message: string,
    durationMs?: number,
    technicalError?: string
  ) => {
    logs.push({
      stage,
      timestamp: new Date().toISOString(),
      durationMs,
      message,
      technicalError,
    });
    await updateJob({ stage });
  };

  const loadPages = async (): Promise<JobPageRow[]> => {
    const { data, error } = await supabase
      .from('job_pages')
      .select('*')
      .eq('job_id', jobId)
      .order('page_index', { ascending: true });
    if (error) {
      throw new Error(`Failed to load job pages: ${error.message}`);
    }
    return (data ?? []) as JobPageRow[];
  };

  const downloadImage = async (storagePath: string, pageNum: number): Promise<Buffer> => {
    const { data: fileData, error: downloadError } = await supabase.storage
      .from('note-images')
      .download(storagePath);
    if (downloadError || !fileData) {
      console.error(`[DEBUG:PIPELINE] Storage download error for page ${pageNum}:`, downloadError);
      throw new Error(`Failed to download page ${pageNum} from storage: ${downloadError?.message}`);
    }
    return Buffer.from(await fileData.arrayBuffer());
  };

  console.log(`\n[DEBUG:PIPELINE] === runPipelineJob started for Job: ${jobId}, Note: ${noteId} (mode: ${pipelineMode}) ===`);
  try {
    // Keep the existing job log so resumed runs append instead of overwriting.
    const { data: existingJob } = await supabase
      .from('jobs')
      .select('log')
      .eq('id', jobId)
      .maybeSingle();
    if (existingJob && Array.isArray(existingJob.log)) {
      logs.push(...(existingJob.log as unknown as JobLogEntry[]));
    }

    // 0. Fetch Note and Associated Images
    const { data: note, error: noteError } = await supabase
      .from('notes')
      .select('id, title, notebook_id')
      .eq('id', noteId)
      .single();

    if (noteError || !note) {
      console.error(`[DEBUG:PIPELINE] Note fetch error:`, noteError);
      throw new Error(`Note ${noteId} not found in database.`);
    }

    const { data: images, error: imagesError } = await supabase
      .from('images')
      .select('*')
      .eq('note_id', noteId)
      .order('order_index', { ascending: true });

    if (imagesError || !images || images.length === 0) {
      console.error(`[DEBUG:PIPELINE] No images found for note ${noteId}:`, imagesError);
      throw new Error('No manuscript images found for this note.');
    }
    const imagesById = new Map(images.map((img) => [img.id, img]));

    await updateJob({ status: 'processing' });

    const preparedBuffers = new Map<string, Buffer>();
    let pages = await loadPages();

    // -------------------------------------------------------------------------
    // FIRST RUN: STAGE 1 & 2 (Preprocess & Quality Gate) for every page, then
    // create one job_pages row per image.
    // -------------------------------------------------------------------------
    if (pages.length === 0) {
      for (let i = 0; i < images.length; i++) {
        const img = images[i];
        const pageNum = i + 1;
        const stageStart = now();

        await appendAndSyncLog(
          'preparing_photo',
          `Preparing page ${pageNum} (EXIF auto-rotation, contrast calibration, sharpness test)...`
        );

        const inputBuffer = await downloadImage(img.storage_path, pageNum);
        const preprocessed = await runPreprocessImage(inputBuffer);
        const quality = await runAssessImageQuality(preprocessed.buffer);
        const stageDuration = now() - stageStart;
        console.log(`[DEBUG:PIPELINE] [Page ${pageNum}] Quality assessment: passed=${quality.passed}, blurScore=${quality.blurScore}, brightness=${quality.brightness}`);

        if (!quality.passed) {
          await supabase
            .from('images')
            .update({ quality_status: quality.qualityStatus })
            .eq('id', img.id);

          const friendlyMessage =
            quality.friendlyMessage ||
            `Page ${pageNum} did not meet image quality requirements. Please retake the photo.`;

          await appendAndSyncLog(
            'quality_gate',
            `Quality check failed for page ${pageNum}: ${friendlyMessage}`,
            stageDuration,
            quality.technicalDetails
          );

          await updateJob({
            status: 'failed',
            stage: 'preparing_photo',
            error: friendlyMessage,
          });

          return {
            success: false,
            status: 'failed',
            jobId,
            noteId,
            error: friendlyMessage,
            technicalError: quality.technicalDetails,
          };
        }

        await supabase
          .from('images')
          .update({ quality_status: 'passed' })
          .eq('id', img.id);

        preparedBuffers.set(img.id, preprocessed.buffer);

        await appendAndSyncLog(
          'preparing_photo',
          `Page ${pageNum} prepared and verified (blur score: ${quality.blurScore}, brightness: ${quality.brightness}).`,
          stageDuration
        );
      }

      // ignoreDuplicates makes concurrent first runs safe (unique job_id + page_index).
      const { error: insertPagesError } = await supabase.from('job_pages').upsert(
        images.map((img, index) => ({
          job_id: jobId,
          image_id: img.id,
          page_index: index,
          status: 'queued' as const,
        })),
        { onConflict: 'job_id,page_index', ignoreDuplicates: true }
      );
      if (insertPagesError) {
        throw new Error(`Failed to initialize job pages: ${insertPagesError.message}`);
      }
      pages = await loadPages();
    } else {
      const doneCount = pages.filter((p) => p.status === 'done').length;
      await appendAndSyncLog(
        'reading_handwriting',
        `Resuming processing: ${doneCount} of ${pages.length} pages already finished.`
      );
    }

    const totalPages = pages.length;

    // -------------------------------------------------------------------------
    // STAGE 3 + 4 per page (sequential, persisted before moving on)
    // -------------------------------------------------------------------------
    const processPage = async (
      buffer: Buffer,
      pageNum: number
    ): Promise<PageResultPayload & { pendingFigures?: PageFigure[] }> => {
      const onRetry = async (nextAttempt: number, _delayMs: number, reason: string) => {
        console.log(`[DEBUG:PIPELINE] [Page ${pageNum}] Retry #${nextAttempt}: ${reason}`);
        await appendAndSyncLog('reading_handwriting', `Page ${pageNum} (attempt ${nextAttempt}): ${reason}`);
      };
      const onFallback = async (model: string, primaryError: unknown) => {
        await appendAndSyncLog(
          'reading_handwriting',
          formatFallbackLogMessage(`Page ${pageNum}`, model, primaryError)
        );
      };

      if (pipelineMode === 'combined') {
        const combinedResult = await executeWithRetryAndFallback(
          (modelOverride) =>
            runExtractAndCleanPage(buffer, 'image/jpeg', {
              sessionTitle: note.title,
              ...(modelOverride ? { model: modelOverride } : {}),
            }),
          callTimeoutMs,
          `Combined extract+clean for page ${pageNum}`,
          fallbackModel,
          onRetry,
          onFallback,
          3,
          retryBaseDelayMs,
          waitForGeminiSlot,
          hardDeadline
        );
        return {
          mode: 'combined',
          model: combinedResult.model,
          raw_lines: combinedResult.raw_lines,
          markdown: combinedResult.cleaned_markdown,
          uncertain_words: combinedResult.uncertain_words,
          pendingFigures: combinedResult.figures,
        };
      }

      const extractResult = await executeWithRetryAndFallback(
        (modelOverride) =>
          runExtractText(buffer, 'image/jpeg', modelOverride ? { model: modelOverride } : undefined),
        callTimeoutMs,
        `Extraction for page ${pageNum}`,
        fallbackModel,
        onRetry,
        onFallback,
        3,
        retryBaseDelayMs,
        waitForGeminiSlot,
        hardDeadline
      );

      await appendAndSyncLog(
        'reading_handwriting',
        `Page ${pageNum}: ${extractResult.lines.length} lines transcribed, structuring into Markdown...`
      );

      const cleanResult = await executeWithRetryAndFallback(
        (modelOverride) =>
          runCleanAndStructure(extractResult.lines, {
            sessionTitle: note.title,
            ...(modelOverride ? { model: modelOverride } : {}),
          }),
        callTimeoutMs,
        `Markdown cleanup for page ${pageNum}`,
        fallbackModel,
        onRetry,
        onFallback,
        3,
        retryBaseDelayMs,
        waitForGeminiSlot,
        hardDeadline
      );

      const uncertain = new Set<string>();
      for (const line of extractResult.lines) {
        for (const w of line.uncertainWords) {
          if (w.trim()) uncertain.add(w.trim());
        }
      }

      return {
        mode: 'separate',
        model: cleanResult.model,
        raw_lines: extractResult.lines,
        markdown: cleanResult.markdown,
        uncertain_words: Array.from(uncertain),
      };
    };

    let stoppedForTime = false;

    for (const page of pages) {
      if (page.status === 'done') continue;
      if (page.status === 'failed' && page.attempts >= MAX_PAGE_ATTEMPTS) continue;
      if (page.status === 'processing' && !isStale(page.updated_at)) continue;

      if (now() >= softDeadline) {
        stoppedForTime = true;
        break;
      }

      const pageNum = page.page_index + 1;
      const attemptsBeforeClaim = page.attempts;

      // Optimistic claim: only succeeds if nobody changed status/attempts since we read it.
      const { data: claimed, error: claimError } = await supabase
        .from('job_pages')
        .update({ status: 'processing', attempts: attemptsBeforeClaim + 1, error: null })
        .eq('id', page.id)
        .eq('status', page.status)
        .eq('attempts', attemptsBeforeClaim)
        .select('id');

      if (claimError || !claimed || claimed.length !== 1) {
        console.log(`[DEBUG:PIPELINE] [Page ${pageNum}] Already claimed by another run, skipping.`);
        continue;
      }

      const stageStart = now();
      await appendAndSyncLog(
        'reading_handwriting',
        `Reading handwriting on page ${pageNum} of ${totalPages}...`
      );

      try {
        let buffer = preparedBuffers.get(page.image_id);
        if (!buffer) {
          const img = imagesById.get(page.image_id);
          if (!img) {
            throw new Error(`Image for page ${pageNum} no longer exists.`);
          }
          const raw = await downloadImage(img.storage_path, pageNum);
          buffer = (await runPreprocessImage(raw)).buffer;
        }

        const { pendingFigures = [], ...result } = await processPage(buffer, pageNum);

        // Phase 7: crop the page's drawings and link them where the AI marked them.
        // Never fails the page; markers without a saved figure are removed.
        let linked: Awaited<ReturnType<typeof storePageFigures>> = [];
        const pageImage = imagesById.get(page.image_id);
        if (pendingFigures.length > 0 && pageImage) {
          try {
            linked = await runStorePageFigures(supabase, {
              noteId,
              image: pageImage,
              page: buffer,
              figures: pendingFigures,
            });
          } catch (figErr) {
            console.warn(`[DEBUG:PIPELINE] [Page ${pageNum}] Figures skipped:`, figErr);
          }
        }
        result.markdown = linkFigureMarkers(result.markdown, linked);
        if (linked.length > 0) {
          result.figures = linked.map((f) => ({ id: f.id, caption: f.caption }));
          await appendAndSyncLog(
            'reading_handwriting',
            `Page ${pageNum}: ${linked.length} diagram${linked.length === 1 ? '' : 's'} cropped into the note.`
          );
        }

        const { error: saveError } = await supabase
          .from('job_pages')
          .update({ status: 'done', result: result as unknown as Json, error: null })
          .eq('id', page.id);
        if (saveError) {
          throw new Error(`Failed to save page ${pageNum} result: ${saveError.message}`);
        }

        await appendAndSyncLog(
          'reading_handwriting',
          `Page ${pageNum} finished: ${result.raw_lines.length} lines transcribed.`,
          now() - stageStart
        );
      } catch (err) {
        if (isTimeBudgetError(err)) {
          // Not the page's fault: hand it back untouched so the next run picks it up.
          await supabase
            .from('job_pages')
            .update({ status: 'queued', attempts: attemptsBeforeClaim })
            .eq('id', page.id);
          stoppedForTime = true;
          break;
        }

        console.error(`[DEBUG:PIPELINE] [Page ${pageNum}] Page failed after retries/fallback (server-only details):`, err);
        const technicalError = err instanceof Error ? err.message : String(err);
        const friendly = toFriendlyErrorMessage(technicalError);

        await supabase
          .from('job_pages')
          .update({ status: 'failed', error: friendly.slice(0, 300) })
          .eq('id', page.id);

        await appendAndSyncLog(
          'reading_handwriting',
          `Page ${pageNum} could not be transcribed and was skipped: ${friendly}`,
          now() - stageStart,
          technicalError.slice(0, 300)
        );
      }
    }

    // -------------------------------------------------------------------------
    // Decide: resume later, wait for another run, or assemble the note
    // -------------------------------------------------------------------------
    const latest = await loadPages();
    const donePages = latest.filter((p) => p.status === 'done');
    const failedPages = latest.filter((p) => p.status === 'failed');
    const activeElsewhere = latest.some((p) => p.status === 'processing' && !isStale(p.updated_at));
    const stillQueued = latest.some(
      (p) => p.status === 'queued' || (p.status === 'processing' && isStale(p.updated_at))
    );

    if (activeElsewhere) {
      console.log(`[DEBUG:PIPELINE] Another run is still processing pages of job ${jobId}; leaving assembly to it.`);
      return {
        success: true,
        status: 'in_progress',
        jobId,
        noteId,
        pagesDone: donePages.length,
        pagesTotal: latest.length,
      };
    }

    if (stillQueued || stoppedForTime) {
      await appendAndSyncLog(
        'reading_handwriting',
        `Paused after ${donePages.length} of ${latest.length} pages to stay within the time limit. Processing will resume automatically.`
      );
      await updateJob({ status: 'queued' });
      return {
        success: true,
        status: 'resumable',
        jobId,
        noteId,
        pagesDone: donePages.length,
        pagesTotal: latest.length,
      };
    }

    const failedPageNumbers = failedPages.map((p) => p.page_index + 1).sort((a, b) => a - b);

    if (donePages.length === 0) {
      const friendlyMessage =
        failedPages.find((p) => p.error)?.error ||
        'An unexpected error occurred while analyzing notes. Please try again.';
      await appendAndSyncLog('failed', `No pages could be transcribed. ${friendlyMessage}`);
      await updateJob({
        status: 'failed',
        stage: 'failed',
        error: friendlyMessage,
        failed_pages: failedPageNumbers as unknown as Json,
      });
      return {
        success: false,
        status: 'failed',
        jobId,
        noteId,
        error: friendlyMessage,
        failedPages: failedPageNumbers,
        pagesDone: 0,
        pagesTotal: latest.length,
      };
    }

    // Assemble finished pages in page order
    const assembleStart = now();
    await appendAndSyncLog(
      'cleaning_text',
      `Assembling ${donePages.length} finished page${donePages.length === 1 ? '' : 's'} into the draft note...`
    );

    const allExtractedLines: ExtractedLine[] = [];
    const pageMarkdowns: string[] = [];
    for (const page of donePages) {
      const parsed = pageResultSchema.safeParse(page.result);
      if (!parsed.success) {
        throw new Error(`Stored result for page ${page.page_index + 1} is invalid: ${parsed.error.message}`);
      }
      allExtractedLines.push(...parsed.data.raw_lines);
      if (parsed.data.markdown.trim()) {
        pageMarkdowns.push(parsed.data.markdown.trim());
      }
    }
    const finalMarkdown = pageMarkdowns.join('\n\n---\n\n');

    await appendAndSyncLog(
      'cleaning_text',
      'Manuscript successfully structured into Markdown format.',
      now() - assembleStart
    );

    // -------------------------------------------------------------------------
    // STAGE 5: Verify & Flag
    // -------------------------------------------------------------------------
    const verifyStart = now();
    await appendAndSyncLog(
      'checking_mistakes',
      'Comparing extraction against cleaned text to flag uncertain words and model edits...'
    );

    // Broken markers ("[?U? x]", "[?word]") become proper [?word?] flags first,
    // so they are counted, shown on the review page and never published as-is.
    const verification = verifyAndFlag(allExtractedLines, repairMarkers(finalMarkdown).content);

    await appendAndSyncLog(
      'checking_mistakes',
      `Verification complete. Flagged ${verification.flaggedCount} uncertain/altered word tokens for owner review.`,
      now() - verifyStart
    );

    const { error: updateNoteError } = await supabase
      .from('notes')
      .update({
        content: verification.finalContent,
        flags: verification.flags as unknown as Json,
        updated_at: new Date().toISOString(),
      })
      .eq('id', noteId);

    if (updateNoteError) {
      console.error(`[DEBUG:PIPELINE] Failed to save draft note:`, updateNoteError);
      throw new Error(`Failed to save draft note content: ${updateNoteError.message}`);
    }

    if (failedPageNumbers.length > 0) {
      await appendAndSyncLog(
        'draft_ready',
        `Page${failedPageNumbers.length === 1 ? '' : 's'} ${failedPageNumbers.join(', ')} could not be read and ${failedPageNumbers.length === 1 ? 'was' : 'were'} skipped. The other pages were saved to the draft.`
      );
    }

    await appendAndSyncLog('draft_ready', 'Draft note ready for owner review and publishing.');

    await updateJob({
      status: 'draft_ready',
      stage: 'draft_ready',
      error: null,
      failed_pages: failedPageNumbers as unknown as Json,
    });

    console.log(`[DEBUG:PIPELINE] === Pipeline COMPLETED for Job ${jobId} (${donePages.length}/${latest.length} pages) ===\n`);

    return {
      success: true,
      status: 'draft_ready',
      jobId,
      noteId,
      flagsCount: verification.flaggedCount,
      failedPages: failedPageNumbers,
      pagesDone: donePages.length,
      pagesTotal: latest.length,
    };
  } catch (error) {
    console.error('\n[DEBUG:PIPELINE] FATAL PIPELINE EXCEPTION:', error);
    const technicalError = error instanceof Error ? error.message : String(error);
    const friendlyMessage = toFriendlyErrorMessage(technicalError);

    try {
      await appendAndSyncLog('failed', friendlyMessage, undefined, technicalError);
      await updateJob({
        status: 'failed',
        stage: 'failed',
        error: friendlyMessage,
      });
    } catch {
      // Ignore secondary update error
    }

    return {
      success: false,
      status: 'failed',
      jobId,
      noteId,
      error: friendlyMessage,
      technicalError,
    };
  }
}
