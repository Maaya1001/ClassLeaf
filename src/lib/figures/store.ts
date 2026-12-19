import { randomUUID } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/types';
import { cropFigure } from '@/lib/figures/crop';
import type { LinkedFigure } from '@/lib/figures/markdown';
import type { PageFigure } from '@/lib/pipeline/combined';

type Client = SupabaseClient<Database>;

/**
 * Crops a page's drawings and saves them (Phase 7, server only).
 *
 * Files go next to the page photo: <owner>/<note>/figures/<id>.jpg, so the
 * owner-folder storage policies cover them. Runs with the owner's own session
 * (the pipeline client), so RLS applies to the rows as well.
 *
 * A figure that can't be cropped or saved is skipped (its marker is then
 * removed from the note); it never fails the page.
 */
export async function storePageFigures(
  supabase: Client,
  params: {
    noteId: string;
    image: { id: string; storage_path: string };
    page: Buffer;
    figures: PageFigure[];
    crop?: typeof cropFigure;
    log?: (message: string) => void;
  }
): Promise<LinkedFigure[]> {
  const { noteId, image, page, figures } = params;
  const crop = params.crop ?? cropFigure;
  const log = params.log ?? ((m: string) => console.warn(`[FIGURES] ${m}`));
  if (figures.length === 0) return [];

  // A retried page replaces what an earlier attempt saved.
  const { data: previous } = await supabase.from('note_figures').select('id, storage_path').eq('image_id', image.id);
  if (previous && previous.length > 0) {
    await supabase.storage.from('note-images').remove(previous.map((p) => p.storage_path));
    await supabase.from('note_figures').delete().eq('image_id', image.id);
  }

  const folder = image.storage_path.includes('/') ? image.storage_path.slice(0, image.storage_path.lastIndexOf('/')) : '';
  if (!folder) {
    log(`Photo path "${image.storage_path}" has no owner folder; figures skipped.`);
    return [];
  }

  const linked: LinkedFigure[] = [];
  for (const fig of figures) {
    const id = randomUUID();
    const path = `${folder}/figures/${id}.jpg`;
    try {
      const jpeg = await crop(page, fig.box, fig.rotation);
      const { error: uploadError } = await supabase.storage
        .from('note-images')
        .upload(path, jpeg, { contentType: 'image/jpeg', upsert: false });
      if (uploadError) throw new Error(`upload failed: ${uploadError.message}`);
      const { error: insertError } = await supabase.from('note_figures').insert({
        id,
        note_id: noteId,
        image_id: image.id,
        storage_path: path,
        caption: fig.caption.slice(0, 200),
        box: fig.box,
        rotation: fig.rotation,
        figure_index: fig.index,
      });
      if (insertError) {
        await supabase.storage.from('note-images').remove([path]);
        throw new Error(`save failed: ${insertError.message}`);
      }
      linked.push({ index: fig.index, id, caption: fig.caption });
    } catch (err) {
      log(`Figure ${fig.index} skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return linked;
}
