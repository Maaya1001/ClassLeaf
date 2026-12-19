import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/types';

/** Storage paths of a note's diagram crops, for deleting the note's files. */
export async function figurePathsForNote(supabase: SupabaseClient<Database>, noteId: string): Promise<string[]> {
  const { data } = await supabase.from('note_figures').select('storage_path').eq('note_id', noteId);
  return (data ?? []).map((f) => f.storage_path).filter(Boolean);
}
