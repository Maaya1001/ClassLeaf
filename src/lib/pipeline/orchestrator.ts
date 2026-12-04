import { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/lib/supabase/types';
import { getEnv } from '@/lib/env';
import { preprocessImage } from '@/lib/pipeline/preprocess';
import { assessImageQuality } from '@/lib/pipeline/qualityGate';
import { extractText, ExtractedLine } from '@/lib/pipeline/extract';
import { cleanAndStructure } from '@/lib/pipeline/clean';
import { extractAndCleanPage } from '@/lib/pipeline/combined';
import { verifyAndFlag } from '@/lib/pipeline/verify';

export interface PipelineJobParams {
  jobId: string;
  noteId: string;
  supabase: SupabaseClient<Database>;
}

export interface PipelineResult {
  success: boolean;
  jobId: string;
  noteId: string;
  error?: string;
  technicalError?: string;
  flagsCount?: number;
}

export interface JobLogEntry {
  stage: string;
  timestamp: string;
  durationMs?: number;
  message: string;
  technicalError?: string;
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
  const status = extractHttpStatus(err);
  if (status === 400 || status === 401 || status === 403 || status === 404) {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes('invalid api key') || msg.includes('not configured on the server');
}

function shouldTryFallbackModel(err: unknown): boolean {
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
 * and exponential backoff for AI API calls
 */
export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  maxRetries: number = 3,
  baseDelayMs: number = 1500,
  onRetry?: (nextAttempt: number, delayMs: number, reason: string) => Promise<void> | void
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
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
 * Per-job rate pacer ensuring a minimum interval (ms) between the START of
 * consecutive Gemini API calls (including retries, fallback, and cleanup).
 */
export function createJobCallPacer(
  minIntervalMs: number,
  waitFn: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowFn: () => number = () => Date.now()
) {
  let lastCallStartMs: number | null = null;

  return {
    async waitForSlot(): Promise<number> {
      const now = nowFn();
      let waitedMs = 0;

      if (lastCallStartMs !== null && minIntervalMs > 0) {
        const elapsed = now - lastCallStartMs;
        if (elapsed < minIntervalMs) {
          waitedMs = minIntervalMs - elapsed;
          await waitFn(waitedMs);
        }
      }

      lastCallStartMs = nowFn();
      return waitedMs;
    },
  };
}

/**
 * Executes a Gemini pipeline stage with retryWithBackoff; if retries are exhausted
 * (or HTTP 404 is returned for the primary model), tries the exact same request ONCE
 * on the configured fallback model. HTTP 400/401/403 do not retry and do not use fallback.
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
  beforeCall?: () => Promise<unknown>
): Promise<T> {
  const executeSingleAttempt = async (modelOverride?: string): Promise<T> => {
    if (beforeCall) {
      await beforeCall();
    }
    const label = modelOverride ? `${operationName} (fallback ${modelOverride})` : operationName;
    return await withTimeout(runCall(modelOverride), timeoutMs, label);
  };

  try {
    return await retryWithBackoff(
      async () => executeSingleAttempt(),
      maxRetries,
      baseDelayMs,
      onRetry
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
 * Stage 6: Pipeline Orchestrator
 * 
 * Orchestrates the full 5-stage pipeline:
 * 1. Preprocess: Auto-rotate, resize, contrast boost
 * 2. Quality Gate: Laplacian blur check & brightness validation
 * 3. Extract: Vision OCR extraction behind unified interface
 * 4. Clean: Text cleanup & markdown formatting with strict formulas/term preservation
 * 5. Verify: Word-level alteration check & uncertainty flagging
 */
export async function runPipelineJob({
  jobId,
  noteId,
  supabase,
}: PipelineJobParams): Promise<PipelineResult> {
  const logs: JobLogEntry[] = [];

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

    await supabase
      .from('jobs')
      .update({
        stage,
        log: logs as unknown as Database['public']['Tables']['jobs']['Update']['log'],
        updated_at: new Date().toISOString(),
      })
      .eq('id', jobId);
  };

  console.log(`\n[DEBUG:PIPELINE] === runPipelineJob started for Job: ${jobId}, Note: ${noteId} ===`);
  try {
    // 0. Fetch Note and Associated Images
    console.log(`[DEBUG:PIPELINE] Fetching note ${noteId}...`);
    const { data: note, error: noteError } = await supabase
      .from('notes')
      .select('id, title, notebook_id')
      .eq('id', noteId)
      .single();

    if (noteError || !note) {
      console.error(`[DEBUG:PIPELINE] Note fetch error:`, noteError);
      throw new Error(`Note ${noteId} not found in database.`);
    }
    console.log(`[DEBUG:PIPELINE] Note found: "${note.title}", notebookId: ${note.notebook_id}`);

    const { data: images, error: imagesError } = await supabase
      .from('images')
      .select('*')
      .eq('note_id', noteId)
      .order('order_index', { ascending: true });

    if (imagesError || !images || images.length === 0) {
      console.error(`[DEBUG:PIPELINE] No images found for note ${noteId}:`, imagesError);
      throw new Error('No manuscript images found for this note.');
    }
    console.log(`[DEBUG:PIPELINE] Retrieved ${images.length} images from database for note ${noteId}`);

    // Set status to processing
    await supabase
      .from('jobs')
      .update({
        status: 'processing',
        stage: 'preparing_photo',
        updated_at: new Date().toISOString(),
      })
      .eq('id', jobId);

    // -------------------------------------------------------------------------
    // STAGE 1 & 2: Preprocess & Quality Gate
    // -------------------------------------------------------------------------
    const preprocessedImages: { buffer: Buffer; imageId: string; pageNum: number }[] = [];

    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const pageNum = i + 1;
      const stageStart = Date.now();

      console.log(`\n[DEBUG:PIPELINE] [Page ${pageNum}/${images.length}] Downloading from storage: ${img.storage_path}...`);
      await appendAndSyncLog(
        'preparing_photo',
        `Preparing page ${pageNum} (EXIF auto-rotation, contrast calibration, sharpness test)...`
      );

      // Download original image from storage
      const { data: fileData, error: downloadError } = await supabase.storage
        .from('note-images')
        .download(img.storage_path);

      if (downloadError || !fileData) {
        console.error(`[DEBUG:PIPELINE] Storage download error for page ${pageNum}:`, downloadError);
        throw new Error(`Failed to download page ${pageNum} from storage: ${downloadError?.message}`);
      }

      const inputBuffer = Buffer.from(await fileData.arrayBuffer());
      console.log(`[DEBUG:PIPELINE] [Page ${pageNum}] Downloaded ${inputBuffer.length} bytes. Running preprocessing (sharp)...`);

      // Stage 1: Preprocess
      const preprocessed = await preprocessImage(inputBuffer);
      console.log(`[DEBUG:PIPELINE] [Page ${pageNum}] Preprocessed image ready: ${preprocessed.width}x${preprocessed.height}, ${preprocessed.buffer.length} bytes`);

      // Stage 2: Quality Gate
      console.log(`[DEBUG:PIPELINE] [Page ${pageNum}] Running Quality Gate (Laplacian blur variance + brightness check)...`);
      const quality = await assessImageQuality(preprocessed.buffer);
      const stageDuration = Date.now() - stageStart;
      console.log(`[DEBUG:PIPELINE] [Page ${pageNum}] Quality assessment: passed=${quality.passed}, blurScore=${quality.blurScore}, brightness=${quality.brightness}, reason=${quality.reason || 'none'}`);

      if (!quality.passed) {
        console.warn(`[DEBUG:PIPELINE] [Page ${pageNum}] Quality Gate FAILED: ${quality.friendlyMessage} (Details: ${quality.technicalDetails})`);
        // Mark image quality status in DB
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

        // Fail job with friendly message
        await supabase
          .from('jobs')
          .update({
            status: 'failed',
            stage: 'preparing_photo',
            error: friendlyMessage,
            log: logs as unknown as Database['public']['Tables']['jobs']['Update']['log'],
            updated_at: new Date().toISOString(),
          })
          .eq('id', jobId);

        return {
          success: false,
          jobId,
          noteId,
          error: friendlyMessage,
          technicalError: quality.technicalDetails,
        };
      }

      // Mark image quality status as passed
      await supabase
        .from('images')
        .update({ quality_status: 'passed' })
        .eq('id', img.id);

      preprocessedImages.push({
        buffer: preprocessed.buffer,
        imageId: img.id,
        pageNum,
      });

      await appendAndSyncLog(
        'preparing_photo',
        `Page ${pageNum} prepared and verified (blur score: ${quality.blurScore}, brightness: ${quality.brightness}).`,
        stageDuration
      );
    }

    const allExtractedLines: ExtractedLine[] = [];

    const env = getEnv();
    const fallbackModel = env.geminiFallbackModel;
    const pipelineMode = env.pipelineMode;
    const geminiPacer = createJobCallPacer(env.geminiMinIntervalMs);
    const waitForGeminiSlot = () => geminiPacer.waitForSlot();

    let finalMarkdown = '';

    if (pipelineMode === 'combined') {
      // -----------------------------------------------------------------------
      // COMBINED MODE: Stage 3 + Stage 4 in ONE Gemini call per page
      // -----------------------------------------------------------------------
      console.log(`\n[DEBUG:PIPELINE] Starting Combined Mode (Extract + Clean) for ${preprocessedImages.length} pages...`);
      await appendAndSyncLog(
        'reading_handwriting',
        `Reading and structuring ${preprocessedImages.length} manuscript pages (combined mode)...`
      );

      const pageMarkdowns: string[] = [];

      for (const page of preprocessedImages) {
        const stageStart = Date.now();
        console.log(`[DEBUG:PIPELINE] [Page ${page.pageNum}] Calling combined Gemini extractor+cleaner...`);
        await appendAndSyncLog(
          'reading_handwriting',
          `Transcribing and cleaning page ${page.pageNum}...`
        );

        const combinedResult = await executeWithRetryAndFallback(
          (modelOverride) =>
            extractAndCleanPage(page.buffer, 'image/jpeg', {
              sessionTitle: note.title,
              ...(modelOverride ? { model: modelOverride } : {}),
            }),
          45000,
          `Combined extract+clean for page ${page.pageNum}`,
          fallbackModel,
          async (nextAttempt, _delayMs, reason) => {
            console.log(`[DEBUG:PIPELINE] [Page ${page.pageNum}] Retry #${nextAttempt}: ${reason}`);
            await appendAndSyncLog(
              'reading_handwriting',
              `Page ${page.pageNum} (attempt ${nextAttempt}): ${reason}`
            );
          },
          async (model, primaryError) => {
            await appendAndSyncLog(
              'reading_handwriting',
              formatFallbackLogMessage(`Page ${page.pageNum}`, model, primaryError)
            );
          },
          3,
          2000,
          waitForGeminiSlot
        );

        allExtractedLines.push(...combinedResult.raw_lines);
        if (combinedResult.cleaned_markdown) {
          pageMarkdowns.push(combinedResult.cleaned_markdown);
        }

        const stageDuration = Date.now() - stageStart;
        console.log(
          `[DEBUG:PIPELINE] [Page ${page.pageNum}] Combined stage succeeded: ${combinedResult.raw_lines.length} raw lines, ${combinedResult.uncertain_words.length} uncertain words.`
        );
        await appendAndSyncLog(
          'reading_handwriting',
          `Page ${page.pageNum} extracted & cleaned (${combinedResult.raw_lines.length} lines).`,
          stageDuration
        );
      }

      finalMarkdown = pageMarkdowns.join('\n\n---\n\n');
      await appendAndSyncLog(
        'cleaning_text',
        'Manuscript successfully structured into Markdown format.'
      );
    } else {
      // -----------------------------------------------------------------------
      // SEPARATE MODE (Default): Stage 3 per page -> Stage 4 combined cleanup
      // -----------------------------------------------------------------------
      console.log(`\n[DEBUG:PIPELINE] Starting Stage 3: Vision Extraction for ${preprocessedImages.length} pages...`);
      await appendAndSyncLog(
        'reading_handwriting',
        `Reading handwriting across ${preprocessedImages.length} manuscript pages using vision model...`
      );

      for (const page of preprocessedImages) {
        const stageStart = Date.now();

        console.log(`[DEBUG:PIPELINE] [Page ${page.pageNum}] Calling vision model extractor...`);
        await appendAndSyncLog(
          'reading_handwriting',
          `Extracting handwriting lines from page ${page.pageNum}...`
        );

        const extractResult = await executeWithRetryAndFallback(
          (modelOverride) =>
            extractText(
              page.buffer,
              'image/jpeg',
              modelOverride ? { model: modelOverride } : undefined
            ),
          45000,
          `Extraction for page ${page.pageNum}`,
          fallbackModel,
          async (nextAttempt, _delayMs, reason) => {
            console.log(`[DEBUG:PIPELINE] [Page ${page.pageNum}] Retry #${nextAttempt}: ${reason}`);
            await appendAndSyncLog(
              'reading_handwriting',
              `Page ${page.pageNum} (attempt ${nextAttempt}): ${reason}`
            );
          },
          async (model, primaryError) => {
            await appendAndSyncLog(
              'reading_handwriting',
              formatFallbackLogMessage(`Page ${page.pageNum}`, model, primaryError)
            );
          },
          3,
          2000,
          waitForGeminiSlot
        );

        console.log(`[DEBUG:PIPELINE] [Page ${page.pageNum}] Extraction succeeded: ${extractResult.lines.length} lines transcribed.`);
        allExtractedLines.push(...extractResult.lines);
        const stageDuration = Date.now() - stageStart;

        await appendAndSyncLog(
          'reading_handwriting',
          `Page ${page.pageNum} extracted: ${extractResult.lines.length} lines transcribed.`,
          stageDuration
        );
      }

      // -------------------------------------------------------------------------
      // STAGE 4: Clean & Structure Markdown
      // -------------------------------------------------------------------------
      const cleanStart = Date.now();
      console.log(`\n[DEBUG:PIPELINE] Starting Stage 4: Clean & Structure Markdown (${allExtractedLines.length} lines)...`);
      await appendAndSyncLog(
        'cleaning_text',
        'Structuring handwritten manuscript into clean Markdown, formatting lists and equations...'
      );

      const cleanResult = await executeWithRetryAndFallback(
        (modelOverride) =>
          cleanAndStructure(allExtractedLines, {
            sessionTitle: note.title,
            ...(modelOverride ? { model: modelOverride } : {}),
          }),
        45000,
        'Markdown cleanup',
        fallbackModel,
        async (nextAttempt, _delayMs, reason) => {
          console.log(`[DEBUG:PIPELINE] [Clean Stage] Retry #${nextAttempt}: ${reason}`);
          await appendAndSyncLog(
            'cleaning_text',
            `Markdown formatting (attempt ${nextAttempt}): ${reason}`
          );
        },
        async (model, primaryError) => {
          await appendAndSyncLog(
            'cleaning_text',
            formatFallbackLogMessage('Markdown formatting', model, primaryError)
          );
        },
        3,
        2000,
        waitForGeminiSlot
      );

      finalMarkdown = cleanResult.markdown;
      const cleanDuration = Date.now() - cleanStart;
      console.log(`[DEBUG:PIPELINE] Clean stage succeeded in ${cleanDuration}ms. Output length: ${finalMarkdown.length} characters.`);
      await appendAndSyncLog(
        'cleaning_text',
        'Manuscript successfully structured into Markdown format.',
        cleanDuration
      );
    }

    // -------------------------------------------------------------------------
    // STAGE 5: Verify & Flag
    // -------------------------------------------------------------------------
    const verifyStart = Date.now();
    console.log(`\n[DEBUG:PIPELINE] Starting Stage 5: Verify & Flag...`);
    await appendAndSyncLog(
      'checking_mistakes',
      'Comparing extraction against cleaned text to flag uncertain words and model edits...'
    );

    const verification = verifyAndFlag(allExtractedLines, finalMarkdown);
    const verifyDuration = Date.now() - verifyStart;
    console.log(`[DEBUG:PIPELINE] Verification complete in ${verifyDuration}ms. Flagged tokens: ${verification.flaggedCount}`);

    await appendAndSyncLog(
      'checking_mistakes',
      `Verification complete. Flagged ${verification.flaggedCount} uncertain/altered word tokens for owner review.`,
      verifyDuration
    );

    // -------------------------------------------------------------------------
    // Save Final Draft Note and Complete Job
    // -------------------------------------------------------------------------
    console.log(`[DEBUG:PIPELINE] Updating note ${noteId} content and flags in database...`);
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

    await appendAndSyncLog(
      'draft_ready',
      'Draft note ready for owner review and publishing.'
    );

    console.log(`[DEBUG:PIPELINE] Updating job ${jobId} status to 'draft_ready'...`);
    await supabase
      .from('jobs')
      .update({
        status: 'draft_ready',
        stage: 'draft_ready',
        log: logs as unknown as Database['public']['Tables']['jobs']['Update']['log'],
        updated_at: new Date().toISOString(),
      })
      .eq('id', jobId);

    console.log(`[DEBUG:PIPELINE] === Pipeline COMPLETED successfully for Job ${jobId} ===\n`);

    return {
      success: true,
      jobId,
      noteId,
      flagsCount: verification.flaggedCount,
    };
  } catch (error) {
    console.error('\n[DEBUG:PIPELINE] FATAL PIPELINE EXCEPTION:', error);
    const technicalError = error instanceof Error ? error.message : String(error);

    // Provide friendly error message to avoid exposing raw stack or keys
    let friendlyMessage = 'An unexpected error occurred while analyzing notes. Please try again.';
    const lowerTech = technicalError.toLowerCase();
    if (lowerTech.includes('timeout')) {
      friendlyMessage = 'The AI model took too long to respond. Please try again in a few moments.';
    } else if (lowerTech.includes('rate limit')) {
      friendlyMessage = 'Processing capacity is temporarily high. Please wait a moment before trying again.';
    } else if (
      lowerTech.includes('invalid api key') ||
      lowerTech.includes('not configured on the server')
    ) {
      friendlyMessage = 'AI transcription service configuration issue. Please contact support.';
    }

    await appendAndSyncLog('failed', friendlyMessage, undefined, technicalError);

    try {
      await supabase
        .from('jobs')
        .update({
          status: 'failed',
          stage: 'failed',
          error: friendlyMessage,
          log: logs as unknown as Database['public']['Tables']['jobs']['Update']['log'],
          updated_at: new Date().toISOString(),
        })
        .eq('id', jobId);
    } catch {
      // Ignore secondary update error
    }

    return {
      success: false,
      jobId,
      noteId,
      error: friendlyMessage,
      technicalError,
    };
  }
}
