-- =============================================================================
-- ClassLeaf Phase 7: Diagram figures (DOWN)
-- =============================================================================
-- Removes the figures table. The cropped files stay in the note-images bucket
-- under <owner>/<note>/figures/ and can be deleted from Storage if wanted;
-- notes keep their ![caption](/api/figure/…) lines, which then show the caption.

drop policy if exists "note_figures_select_public_published" on public.note_figures;
drop policy if exists "note_figures_owner_all" on public.note_figures;
drop index if exists public.idx_note_figures_note_id;
drop table if exists public.note_figures;
