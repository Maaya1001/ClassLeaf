-- =============================================================================
-- ClassLeaf Phase 7: Diagram figures (UP)
-- =============================================================================
-- One row per diagram the AI found on a page photo. The pipeline crops it from
-- the photo, stores the crop next to the photo in the private note-images
-- bucket (<owner id>/<note id>/figures/<figure id>.jpg, so the existing
-- owner-folder storage policies apply) and links it in the note as
-- ![caption](/api/figure/<figure id>).
--
-- Access mirrors public.images: the owner has full access; anyone may read the
-- row of a figure whose note is published (the /api/figure route then signs the
-- private file for that one path).

create table if not exists public.note_figures (
  id uuid primary key default gen_random_uuid(),
  note_id uuid not null references public.notes(id) on delete cascade,
  image_id uuid not null references public.images(id) on delete cascade,
  storage_path text not null,
  caption text not null default '' check (char_length(caption) <= 200),
  -- [ymin, xmin, ymax, xmax] on the processed photo, each 0–1000
  box jsonb not null,
  rotation smallint not null default 0 check (rotation in (0, 90, 180, 270)),
  figure_index integer not null check (figure_index >= 1),
  created_at timestamptz default now() not null,
  unique (image_id, figure_index)
);

create index if not exists idx_note_figures_note_id on public.note_figures(note_id);

alter table public.note_figures enable row level security;

create policy "note_figures_owner_all"
  on public.note_figures for all
  using (public.is_note_owner(note_id))
  with check (public.is_note_owner(note_id));

create policy "note_figures_select_public_published"
  on public.note_figures for select
  using (
    exists (
      select 1 from public.notes
      where notes.id = note_figures.note_id
        and notes.status = 'published'
    )
  );
