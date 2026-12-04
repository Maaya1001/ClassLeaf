import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/types';
import { validateImageFile } from '@/lib/validations/upload';
import { MAX_IMAGES_PER_UPLOAD } from '@/lib/constants/upload';
import {
  checkUserUploadLimits,
  checkDailyPageCaps,
  type PageCapCounters,
} from '@/lib/limits';

export interface UploadHandlerDeps {
  /** Request-scoped (RLS) Supabase client for the signed-in user. */
  supabase: SupabaseClient<Database>;
  /** Server-only page counters (service role) for the rolling 24h caps. */
  getPageCapCounters: () => PageCapCounters;
  maxPagesPerUserPerDay: number;
  globalDailyPageCap: number;
}

/**
 * POST /api/upload body (CSRF is checked by the route before calling this).
 * Order matters: auth -> abuse limits -> form validation -> 24h page caps ->
 * ownership -> storage/DB writes, so rejected uploads never touch Storage.
 */
export async function handleUploadRequest(
  request: Request,
  deps: UploadHandlerDeps
): Promise<Response> {
  try {
    const { supabase } = deps;
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      console.warn('[DEBUG:UPLOAD] Unauthorized - no active user session');
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.log(`[DEBUG:UPLOAD] Authenticated user: ${user.id} (${user.email})`);

    // Check hourly and daily abuse limits
    const limitCheck = await checkUserUploadLimits(supabase, user.id);
    if (!limitCheck.allowed) {
      console.warn('[DEBUG:UPLOAD] Limit check failed:', limitCheck.error);
      return NextResponse.json({ error: limitCheck.error }, { status: 429 });
    }

    const formData = await request.formData();
    const notebookId = formData.get('notebookId') as string;
    const title = (formData.get('title') as string)?.trim();
    const files = formData.getAll('images') as File[];

    console.log(`[DEBUG:UPLOAD] notebookId: ${notebookId}, title: "${title}", files: ${files?.length}`);

    if (!notebookId) {
      return NextResponse.json(
        { error: 'Notebook ID is required' },
        { status: 400 }
      );
    }

    if (!title) {
      return NextResponse.json(
        { error: 'Note title is required' },
        { status: 400 }
      );
    }

    if (!files || files.length === 0) {
      return NextResponse.json(
        { error: 'At least one photo must be provided' },
        { status: 400 }
      );
    }

    if (files.length > MAX_IMAGES_PER_UPLOAD) {
      return NextResponse.json(
        {
          error: `You cannot upload more than ${MAX_IMAGES_PER_UPLOAD} images at once`,
        },
        { status: 400 }
      );
    }

    // Rolling 24h page caps (per user + global), checked before any storage write
    let pageCounters: PageCapCounters | null = null;
    try {
      pageCounters = deps.getPageCapCounters();
    } catch (err) {
      console.error('[DEBUG:UPLOAD] Page cap counters unavailable; skipping page caps.', err);
    }
    if (pageCounters) {
      const pageCapCheck = await checkDailyPageCaps({
        userId: user.id,
        incomingPages: files.length,
        counters: pageCounters,
        maxPagesPerUserPerDay: deps.maxPagesPerUserPerDay,
        globalDailyPageCap: deps.globalDailyPageCap,
      });
      if (!pageCapCheck.allowed) {
        console.warn('[DEBUG:UPLOAD] Daily page cap reached:', pageCapCheck.error);
        return NextResponse.json({ error: pageCapCheck.error }, { status: 429 });
      }
    }

    // Validate each image
    console.log(`[DEBUG:UPLOAD] Validating ${files.length} image files...`);
    for (const file of files) {
      const validation = validateImageFile(file);
      if (!validation.valid) {
        console.warn(`[DEBUG:UPLOAD] File validation failed for ${file.name}: ${validation.error}`);
        return NextResponse.json({ error: validation.error }, { status: 400 });
      }
    }
    console.log('[DEBUG:UPLOAD] All files validated successfully');

    // Verify notebook ownership
    const { data: notebook, error: nbError } = await supabase
      .from('notebooks')
      .select('id, owner_id')
      .eq('id', notebookId)
      .eq('owner_id', user.id)
      .maybeSingle();

    if (nbError || !notebook) {
      console.warn(`[DEBUG:UPLOAD] Notebook access check failed. notebookId: ${notebookId}, error:`, nbError);
      return NextResponse.json(
        { error: 'Notebook not found or you do not have permission' },
        { status: 404 }
      );
    }
    console.log(`[DEBUG:UPLOAD] Notebook verified: ${notebook.id}`);

    // 1. Create draft note
    const { data: note, error: noteError } = await supabase
      .from('notes')
      .insert({
        notebook_id: notebook.id,
        title,
        content: '',
        status: 'draft',
        flags: [],
      })
      .select()
      .single();

    if (noteError || !note) {
      console.error('[DEBUG:UPLOAD] Note creation error:', noteError);
      return NextResponse.json(
        { error: 'Failed to create draft note' },
        { status: 500 }
      );
    }
    console.log(`[DEBUG:UPLOAD] Draft note created with ID: ${note.id}`);

    // 2. Upload images to private storage bucket under owner's user ID folder
    const uploadedImagesData: { storage_path: string; order_index: number }[] = [];

    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      const rawExt = file.name.split('.').pop()?.toLowerCase() || 'jpg';
      const safeExt = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'].includes(rawExt)
        ? rawExt
        : 'jpg';
      const uniqueFilename = `${index + 1}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${safeExt}`;
      const storagePath = `${user.id}/${note.id}/${uniqueFilename}`;

      console.log(`[DEBUG:UPLOAD] Uploading image ${index + 1}/${files.length} (${file.name}, ${file.size} bytes) -> storage path: ${storagePath}`);

      const arrayBuffer = await file.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      const { error: uploadError } = await supabase.storage
        .from('note-images')
        .upload(storagePath, buffer, {
          contentType: file.type || 'image/jpeg',
          upsert: false,
        });

      if (uploadError) {
        console.error(`[DEBUG:UPLOAD] Storage upload error for ${file.name}:`, uploadError);
        return NextResponse.json(
          { error: `Failed to upload image: ${file.name}` },
          { status: 500 }
        );
      }

      uploadedImagesData.push({
        storage_path: storagePath,
        order_index: index,
      });
    }
    console.log(`[DEBUG:UPLOAD] Successfully stored ${uploadedImagesData.length} images in storage`);

    // 3. Insert images rows
    const imagesInsertPayload = uploadedImagesData.map((img) => ({
      note_id: note.id,
      storage_path: img.storage_path,
      order_index: img.order_index,
      quality_status: 'passed' as const,
    }));

    const { error: imagesError } = await supabase
      .from('images')
      .insert(imagesInsertPayload);

    if (imagesError) {
      console.error('[DEBUG:UPLOAD] Images db insert error:', imagesError);
      return NextResponse.json(
        { error: 'Failed to record image metadata' },
        { status: 500 }
      );
    }
    console.log('[DEBUG:UPLOAD] Recorded image metadata in database');

    // 4. Create async processing job
    const initialLog = [
      {
        stage: 'queued',
        timestamp: new Date().toISOString(),
        message: 'Job received and queued for processing',
      },
    ];

    const { data: job, error: jobError } = await supabase
      .from('jobs')
      .insert({
        notebook_id: notebook.id,
        note_id: note.id,
        status: 'queued',
        stage: 'queued',
        log: initialLog,
      })
      .select()
      .single();

    if (jobError || !job) {
      console.error('[DEBUG:UPLOAD] Job creation error:', jobError);
      return NextResponse.json(
        { error: 'Failed to create processing job' },
        { status: 500 }
      );
    }

    console.log(`[DEBUG:UPLOAD] Successfully created job: ${job.id}. Upload finished.\n`);

    return NextResponse.json(
      {
        message: 'Upload successful. Job created.',
        jobId: job.id,
        noteId: note.id,
      },
      { status: 201 }
    );
  } catch (error) {
    console.error('[DEBUG:UPLOAD] Unhandled upload route error:', error);
    return NextResponse.json(
      { error: 'Internal server error during upload' },
      { status: 500 }
    );
  }
}
