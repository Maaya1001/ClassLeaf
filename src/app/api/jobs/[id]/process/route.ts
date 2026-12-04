import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { verifyCsrfOrigin } from '@/lib/security';
import {
  runPipelineJob,
  PROCESS_TIME_BUDGET_MS,
  STALE_LOCK_MS,
} from '@/lib/pipeline/orchestrator';

// Each invocation processes as many pages as fit in PROCESS_TIME_BUDGET_MS (155s),
// then exits cleanly; the client re-triggers to resume remaining pages.
export const maxDuration = 180;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const requestStartedAt = Date.now();
  console.log('\n[DEBUG:PROCESS] === POST /api/jobs/[id]/process called ===');
  if (!verifyCsrfOrigin(request)) {
    console.warn('[DEBUG:PROCESS] CSRF check failed');
    return NextResponse.json(
      { error: 'Invalid origin or CSRF check failed' },
      { status: 403 }
    );
  }

  try {
    const { id: jobId } = await params;
    console.log(`[DEBUG:PROCESS] Processing requested for jobId: ${jobId}`);
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      console.warn('[DEBUG:PROCESS] Unauthorized - no active user session');
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.log(`[DEBUG:PROCESS] Authenticated user: ${user.id}`);

    // Fetch the job and verify owner permissions
    const { data: job, error: jobFetchError } = await supabase
      .from('jobs')
      .select('*, notebooks(owner_id)')
      .eq('id', jobId)
      .maybeSingle();

    if (jobFetchError || !job) {
      console.warn(`[DEBUG:PROCESS] Job fetch error or not found: ${jobId}`, jobFetchError);
      return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    }

    // Verify notebook ownership
    if (job.notebooks?.owner_id !== user.id) {
      console.warn(`[DEBUG:PROCESS] Forbidden - user ${user.id} does not own notebook of job ${jobId}`);
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (!job.note_id) {
      console.warn(`[DEBUG:PROCESS] Job ${jobId} has no associated note_id`);
      return NextResponse.json(
        { error: 'Job has no associated note ID' },
        { status: 400 }
      );
    }

    console.log(`[DEBUG:PROCESS] Found job: status=${job.status}, stage=${job.stage}, note_id=${job.note_id}`);

    // IDEMPOTENCY CHECK:
    // If the job is already completed or currently in progress, do not duplicate work.
    if (job.status === 'draft_ready') {
      console.log(`[DEBUG:PROCESS] Idempotent exit: Job ${jobId} is already draft_ready.`);
      return NextResponse.json({
        message: 'Job has already been processed',
        status: 'draft_ready',
        jobId: job.id,
        noteId: job.note_id,
      });
    }

    // A run that crashed or was killed leaves the job 'processing' with no further
    // updates; after STALE_LOCK_MS (longer than maxDuration) it may be resumed safely.
    const lastUpdateMs = Date.parse(job.updated_at);
    const isStaleLock =
      Number.isFinite(lastUpdateMs) && Date.now() - lastUpdateMs > STALE_LOCK_MS;

    if (job.status === 'processing' && !isStaleLock) {
      console.log(`[DEBUG:PROCESS] Idempotent exit: Job ${jobId} is currently being processed.`);
      return NextResponse.json({
        message: 'Job is currently being processed',
        status: 'processing',
        jobId: job.id,
        noteId: job.note_id,
      });
    }

    // Execute the real five-stage AI pipeline
    console.log(`[DEBUG:PROCESS] Starting AI Pipeline for job ${jobId}, note ${job.note_id}...`);
    const result = await runPipelineJob({
      jobId,
      noteId: job.note_id,
      supabase,
      startedAtMs: requestStartedAt,
      timeBudgetMs: PROCESS_TIME_BUDGET_MS,
    });

    console.log(`[DEBUG:PROCESS] AI Pipeline execution result:`, {
      success: result.success,
      status: result.status,
      jobId: result.jobId,
      error: result.error,
      flagsCount: result.flagsCount,
      pagesDone: result.pagesDone,
      pagesTotal: result.pagesTotal,
    });

    if (!result.success) {
      return NextResponse.json(
        {
          error: result.error || 'Pipeline processing failed',
          technicalError: result.technicalError,
          jobId,
          noteId: job.note_id,
          status: 'failed',
        },
        { status: 200 }
      );
    }

    if (result.status === 'resumable' || result.status === 'in_progress') {
      return NextResponse.json({
        message:
          result.status === 'resumable'
            ? 'Processing paused to stay within the time limit; call again to resume'
            : 'Job is currently being processed',
        status: result.status === 'resumable' ? 'resumable' : 'processing',
        jobId: result.jobId,
        noteId: result.noteId,
        pagesDone: result.pagesDone,
        pagesTotal: result.pagesTotal,
      });
    }

    return NextResponse.json({
      message: 'Processing complete',
      status: 'draft_ready',
      jobId: result.jobId,
      noteId: result.noteId,
      flagsCount: result.flagsCount,
      failedPages: result.failedPages ?? [],
    });
  } catch (error) {
    console.error('[DEBUG:PROCESS] Unexpected route exception:', error);
    return NextResponse.json(
      { error: 'Internal server error during job processing' },
      { status: 500 }
    );
  }
}
