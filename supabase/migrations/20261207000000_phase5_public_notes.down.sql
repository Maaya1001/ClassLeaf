-- =============================================================================
-- ClassLeaf Phase 5: Public Notebook Page (DOWN)
-- =============================================================================

drop index if exists public.notes_notebook_id_slug_key;

alter table public.notes
drop constraint if exists notes_slug_format;

alter table public.notes
drop column if exists slug;
