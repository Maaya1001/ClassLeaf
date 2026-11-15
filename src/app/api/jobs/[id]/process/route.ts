import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { verifyCsrfOrigin } from '@/lib/security';
import { runPipelineJob } from '@/lib/pipeline/orchestrator';

export const maxDuration = 180; // Allow sufficient time for async pipeline execution across multi-page batches

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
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

    if (job.status === 'processing') {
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
    });

    console.log(`[DEBUG:PROCESS] AI Pipeline execution result:`, {
      success: result.success,
      jobId: result.jobId,
      error: result.error,
      flagsCount: result.flagsCount,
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

    return NextResponse.json({
      message: 'Processing complete',
      status: 'draft_ready',
      jobId: result.jobId,
      noteId: result.noteId,
      flagsCount: result.flagsCount,
    });
  } catch (error) {
    console.error('[DEBUG:PROCESS] Unexpected route exception:', error);
    return NextResponse.json(
      { error: 'Internal server error during job processing' },
      { status: 500 }
    );
  }
}
