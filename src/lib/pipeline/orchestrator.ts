import { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/lib/supabase/types';
import { preprocessImage } from '@/lib/pipeline/preprocess';
import { assessImageQuality } from '@/lib/pipeline/qualityGate';
import { extractText, ExtractedLine } from '@/lib/pipeline/extract';
import { cleanAndStructure } from '@/lib/pipeline/clean';
import { verifyAndFlag, NoteFlag } from '@/lib/pipeline/verify';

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
 * Retry helper with exponential backoff for Groq LLM API calls
 */
export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  maxRetries: number = 2,
  baseDelayMs: number = 1500
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt <= maxRetries) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1);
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

  try {
    // 0. Fetch Note and Associated Images
    const { data: note, error: noteError } = await supabase
      .from('notes')
      .select('id, title, notebook_id')
      .eq('id', noteId)
      .single();

    if (noteError || !note) {
      throw new Error(`Note ${noteId} not found in database.`);
    }

    const { data: images, error: imagesError } = await supabase
      .from('images')
      .select('*')
      .eq('note_id', noteId)
      .order('order_index', { ascending: true });

    if (imagesError || !images || images.length === 0) {
      throw new Error('No manuscript images found for this note.');
    }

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

      await appendAndSyncLog(
        'preparing_photo',
        `Preparing page ${pageNum} (EXIF auto-rotation, contrast calibration, sharpness test)...`
      );

      // Download original image from storage
      const { data: fileData, error: downloadError } = await supabase.storage
        .from('note-images')
        .download(img.storage_path);

      if (downloadError || !fileData) {
        throw new Error(`Failed to download page ${pageNum} from storage: ${downloadError?.message}`);
      }

      const inputBuffer = Buffer.from(await fileData.arrayBuffer());

      // Stage 1: Preprocess
      const preprocessed = await preprocessImage(inputBuffer);

      // Stage 2: Quality Gate
      const quality = await assessImageQuality(preprocessed.buffer);
      const stageDuration = Date.now() - stageStart;

      if (!quality.passed) {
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
    await appendAndSyncLog(
      'reading_handwriting',
      `Reading handwriting across ${preprocessedImages.length} manuscript pages using vision model...`
    );

    const allExtractedLines: ExtractedLine[] = [];

    for (const page of preprocessedImages) {
      const stageStart = Date.now();

      await appendAndSyncLog(
        'reading_handwriting',
        `Extracting handwriting lines from page ${page.pageNum}...`
      );

      const extractResult = await retryWithBackoff(async (attempt) => {
        if (attempt > 1) {
          await appendAndSyncLog(
            'reading_handwriting',
            `Retrying page ${page.pageNum} extraction (attempt ${attempt})...`
          );
        }
        return withTimeout(
          extractText(page.buffer, 'image/jpeg'),
          45000,
          `Extraction for page ${page.pageNum}`
        );
      });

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
    await appendAndSyncLog(
      'cleaning_text',
      'Structuring handwritten manuscript into clean Markdown, formatting lists and equations...'
    );

    const cleanResult = await retryWithBackoff(async (attempt) => {
      if (attempt > 1) {
        await appendAndSyncLog(
          'cleaning_text',
          `Retrying markdown cleanup (attempt ${attempt})...`
        );
      }
      return withTimeout(
        cleanAndStructure(allExtractedLines, { sessionTitle: note.title }),
        45000,
        'Markdown cleanup'
      );
    });

    const cleanDuration = Date.now() - cleanStart;
    await appendAndSyncLog(
      'cleaning_text',
      'Manuscript successfully structured into Markdown format.',
      cleanDuration
    );

    // -------------------------------------------------------------------------
    // STAGE 5: Verify & Flag
    // -------------------------------------------------------------------------
    const verifyStart = Date.now();
    await appendAndSyncLog(
      'checking_mistakes',
      'Comparing extraction against cleaned text to flag uncertain words and model edits...'
    );

    const verification = verifyAndFlag(allExtractedLines, cleanResult.markdown);
    const verifyDuration = Date.now() - verifyStart;

    await appendAndSyncLog(
      'checking_mistakes',
      `Verification complete. Flagged ${verification.flaggedCount} uncertain/altered word tokens for owner review.`,
      verifyDuration
    );

    // -------------------------------------------------------------------------
    // Save Final Draft Note and Complete Job
    // -------------------------------------------------------------------------
    const { error: updateNoteError } = await supabase
      .from('notes')
      .update({
        content: verification.finalContent,
        flags: verification.flags as unknown as Json,
        updated_at: new Date().toISOString(),
      })
      .eq('id', noteId);

    if (updateNoteError) {
      throw new Error(`Failed to save draft note content: ${updateNoteError.message}`);
    }

    await appendAndSyncLog(
      'draft_ready',
      'Draft note ready for owner review and publishing.'
    );

    await supabase
      .from('jobs')
      .update({
        status: 'draft_ready',
        stage: 'draft_ready',
        log: logs as unknown as Database['public']['Tables']['jobs']['Update']['log'],
        updated_at: new Date().toISOString(),
      })
      .eq('id', jobId);

    return {
      success: true,
      jobId,
      noteId,
      flagsCount: verification.flaggedCount,
    };
  } catch (error) {
    console.error('Pipeline job failure:', error);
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
    };
  }
}
