import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { verifyCsrfOrigin } from '@/lib/security';
import { runPipelineJob } from '@/lib/pipeline/orchestrator';

export const maxDuration = 60; // Allow sufficient time for async pipeline execution

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json(
      { error: 'Invalid origin or CSRF check failed' },
      { status: 403 }
    );
  }

  try {
    const { id: jobId } = await params;
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Fetch the job and verify owner permissions
    const { data: job, error: jobFetchError } = await supabase
      .from('jobs')
      .select('*, notebooks(owner_id)')
      .eq('id', jobId)
      .maybeSingle();

    if (jobFetchError || !job) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    }

    // Verify notebook ownership
    if (job.notebooks?.owner_id !== user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (!job.note_id) {
      return NextResponse.json(
        { error: 'Job has no associated note ID' },
        { status: 400 }
      );
    }

    // IDEMPOTENCY CHECK:
    // If the job is already completed or currently in progress, do not duplicate work.
    if (job.status === 'draft_ready') {
      return NextResponse.json({
        message: 'Job has already been processed',
        status: 'draft_ready',
        jobId: job.id,
        noteId: job.note_id,
      });
    }

    if (job.status === 'processing') {
      return NextResponse.json({
        message: 'Job is currently being processed',
        status: 'processing',
        jobId: job.id,
        noteId: job.note_id,
      });
    }

    // Execute the real five-stage AI pipeline
    const result = await runPipelineJob({
      jobId,
      noteId: job.note_id,
      supabase,
    });

    if (!result.success) {
      return NextResponse.json(
        {
          error: result.error || 'Pipeline processing failed',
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
    console.error('Job processing route error:', error);
    return NextResponse.json(
      { error: 'Internal server error during job processing' },
      { status: 500 }
    );
  }
}
