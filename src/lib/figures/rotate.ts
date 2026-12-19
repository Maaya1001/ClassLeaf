import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/types';
import { preprocessImage } from '@/lib/pipeline/preprocess';
import { cropFigure, normalizeBox, normalizeRotation, type FigureRotation } from '@/lib/figures/crop';
import { isImageId } from '@/lib/public/image';

type Client = SupabaseClient<Database>;

export type RotateResult =
  | { ok: true; rotation: FigureRotation }
  | { ok: false; status: 400 | 404 | 500; error: string };

/**
 * "Turn" on the review page: re-crops a figure from its original page photo a
 * quarter turn further (clockwise, or counter-clockwise with direction
 * "left") and overwrites the stored file (Phase 7).
 *
 * The AI's guess of which way a sideways page faces is not always right, so
 * the owner can fix it. Runs with the owner's session: the row is only
 * visible to its owner (RLS), and the file is in their storage folder. The
 * photo goes through the same preprocessing as in the pipeline, so the saved
 * box still lines up.
 */
export async function rotateFigure(
  supabase: Client,
  figureId: string,
  deps: { preprocess?: typeof preprocessImage; crop?: typeof cropFigure; direction?: 'left' | 'right' } = {}
): Promise<RotateResult> {
  if (!isImageId(figureId)) return { ok: false, status: 400, error: 'Invalid figure.' };
  const preprocess = deps.preprocess ?? preprocessImage;
  const crop = deps.crop ?? cropFigure;

  const { data: fig } = await supabase
    .from('note_figures')
    .select('id, image_id, storage_path, box, rotation')
    .eq('id', figureId)
    .maybeSingle();
  if (!fig) return { ok: false, status: 404, error: 'Figure not found.' };

  const box = normalizeBox(fig.box);
  if (!box) return { ok: false, status: 500, error: 'This figure can’t be turned.' };

  const { data: image } = await supabase.from('images').select('storage_path').eq('id', fig.image_id).maybeSingle();
  if (!image?.storage_path) return { ok: false, status: 404, error: 'The page photo is gone.' };

  const { data: file, error: downloadError } = await supabase.storage.from('note-images').download(image.storage_path);
  if (downloadError || !file) return { ok: false, status: 500, error: 'Couldn’t load the page photo.' };

  const step = deps.direction === 'left' ? 270 : 90;
  const rotation = normalizeRotation((normalizeRotation(fig.rotation) + step) % 360);
  try {
    const page = await preprocess(Buffer.from(await file.arrayBuffer()));
    const jpeg = await crop(page.buffer, box, rotation);
    const { error: uploadError } = await supabase.storage
      .from('note-images')
      .upload(fig.storage_path, jpeg, { contentType: 'image/jpeg', upsert: true });
    if (uploadError) throw new Error(uploadError.message);
  } catch (err) {
    console.error('[FIGURES] Turn failed:', err instanceof Error ? err.message : err);
    return { ok: false, status: 500, error: 'Couldn’t turn the figure. Please try again.' };
  }

  const { error: updateError } = await supabase.from('note_figures').update({ rotation }).eq('id', figureId);
  if (updateError) return { ok: false, status: 500, error: 'Couldn’t save the new direction.' };
  return { ok: true, rotation };
}
