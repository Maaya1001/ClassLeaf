import { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/lib/supabase/types';
import { preprocessImage } from '@/lib/pipeline/preprocess';
import { assessImageQuality } from '@/lib/pipeline/qualityGate';
import { extractText, ExtractedLine } from '@/lib/pipeline/extract';
import { cleanAndStructure } from '@/lib/pipeline/clean';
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
 * Helper to extract exact rate limit delay requested by Groq (in milliseconds)
 */
export function extractRateLimitDelayMs(errorText: string): number | null {
  if (!errorText) return null;

  // Match "Please try again in 12.3675s" or similar
  const secMatch = errorText.match(/try again in ([\d\.]+)s/i);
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
  const retryAfterMatch = errorText.match(/retry-after:\s*(\d+)/i);
  if (retryAfterMatch && retryAfterMatch[1]) {
    const seconds = parseInt(retryAfterMatch[1], 10);
    if (!isNaN(seconds)) {
      return Math.ceil((seconds + 1.5) * 1000);
    }
  }

  // Fallback for general rate limit errors without explicit time
  if (errorText.toLowerCase().includes('rate limit')) {
    return 14000;
  }

  return null;
}

/**
 * Retry helper with smart rate-limit detection and exponential backoff for Groq LLM API calls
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

    // -------------------------------------------------------------------------
    // STAGE 3: Extract Handwriting (Vision Model)
    // -------------------------------------------------------------------------
    console.log(`\n[DEBUG:PIPELINE] Starting Stage 3: Vision Extraction for ${preprocessedImages.length} pages...`);
    await appendAndSyncLog(
      'reading_handwriting',
      `Reading handwriting across ${preprocessedImages.length} manuscript pages using vision model...`
    );

    const allExtractedLines: ExtractedLine[] = [];

    for (const page of preprocessedImages) {
      const stageStart = Date.now();

      console.log(`[DEBUG:PIPELINE] [Page ${page.pageNum}] Calling vision model extractor...`);
      await appendAndSyncLog(
        'reading_handwriting',
        `Extracting handwriting lines from page ${page.pageNum}...`
      );

      const extractResult = await retryWithBackoff(
        async () => {
          return withTimeout(
            extractText(page.buffer, 'image/jpeg'),
            45000,
            `Extraction for page ${page.pageNum}`
          );
        },
        3, // up to 3 retries (sufficient to wait out rate limit replenishments)
        2000,
        async (nextAttempt, delayMs, reason) => {
          console.log(`[DEBUG:PIPELINE] [Page ${page.pageNum}] Retry #${nextAttempt}: ${reason}`);
          await appendAndSyncLog(
            'reading_handwriting',
            `Page ${page.pageNum} (attempt ${nextAttempt}): ${reason}`
          );
        }
      );

      console.log(`[DEBUG:PIPELINE] [Page ${page.pageNum}] Extraction succeeded: ${extractResult.lines.length} lines transcribed.`);
      allExtractedLines.push(...extractResult.lines);
      const stageDuration = Date.now() - stageStart;

      await appendAndSyncLog(
        'reading_handwriting',
        `Page ${page.pageNum} extracted: ${extractResult.lines.length} lines transcribed.`,
        stageDuration
      );

      // Add a 1.2-second breather between pages to pace token consumption smoothly
      if (page.pageNum < preprocessedImages.length) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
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

    const cleanResult = await retryWithBackoff(
      async () => {
        return withTimeout(
          cleanAndStructure(allExtractedLines, { sessionTitle: note.title }),
          45000,
          'Markdown cleanup'
        );
      },
      3,
      2000,
      async (nextAttempt, delayMs, reason) => {
        console.log(`[DEBUG:PIPELINE] [Clean Stage] Retry #${nextAttempt}: ${reason}`);
        await appendAndSyncLog(
          'cleaning_text',
          `Markdown formatting (attempt ${nextAttempt}): ${reason}`
        );
      }
    );

    const cleanDuration = Date.now() - cleanStart;
    console.log(`[DEBUG:PIPELINE] Clean stage succeeded in ${cleanDuration}ms. Output length: ${cleanResult.markdown.length} characters.`);
    await appendAndSyncLog(
      'cleaning_text',
      'Manuscript successfully structured into Markdown format.',
      cleanDuration
    );

    // -------------------------------------------------------------------------
    // STAGE 5: Verify & Flag
    // -------------------------------------------------------------------------
    const verifyStart = Date.now();
    console.log(`\n[DEBUG:PIPELINE] Starting Stage 5: Verify & Flag...`);
    await appendAndSyncLog(
      'checking_mistakes',
      'Comparing extraction against cleaned text to flag uncertain words and model edits...'
    );

    const verification = verifyAndFlag(allExtractedLines, cleanResult.markdown);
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
    if (technicalError.toLowerCase().includes('timeout')) {
      friendlyMessage = 'The AI model took too long to respond. Please try again in a few moments.';
    } else if (technicalError.toLowerCase().includes('rate limit')) {
      friendlyMessage = 'Processing capacity is temporarily high. Please wait a moment before trying again.';
    } else if (technicalError.toLowerCase().includes('invalid api key')) {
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
