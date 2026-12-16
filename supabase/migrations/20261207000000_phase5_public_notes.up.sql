-- =============================================================================
-- ClassLeaf Phase 5: Public Notebook Page (UP)
-- - notes.slug: stable per-note URL segment for /[username]/[project]/[slug].
--   Set by the app on first publish and never changed afterwards (it survives
--   unpublish/republish and title edits, so shared links keep working).
-- - Backfills slugs for notes that are already published.
-- =============================================================================

alter table public.notes
add column if not exists slug text;

alter table public.notes
drop constraint if exists notes_slug_format;
alter table public.notes
add constraint notes_slug_format check (
  slug is null
  or (char_length(slug) between 1 and 80 and slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);

create unique index if not exists notes_notebook_id_slug_key
  on public.notes (notebook_id, slug)
  where slug is not null;

-- Backfill: slugify the title (same rule as src/lib/public/slug.ts), and give
-- duplicates within a notebook a short id suffix so the unique index holds.
-- The updated_at trigger is paused so adding a slug doesn't count as an edit
-- (the public page shows "Updated <date>" from it).
alter table public.notes disable trigger trigger_notes_updated_at;

with base as (
  select
    id,
    notebook_id,
    created_at,
    coalesce(
      nullif(
        trim(both '-' from left(
          trim(both '-' from regexp_replace(lower(title), '[^a-z0-9]+', '-', 'g')),
          60
        )),
        ''
      ),
      'note'
    ) as base_slug
  from public.notes
  where status = 'published' and slug is null
),
ranked as (
  select
    id,
    base_slug,
    row_number() over (partition by notebook_id, base_slug order by created_at, id) as rn
  from base
)
update public.notes n
set slug = case
  when r.rn = 1 then r.base_slug
  else r.base_slug || '-' || left(replace(n.id::text, '-', ''), 6)
end
from ranked r
where n.id = r.id;

alter table public.notes enable trigger trigger_notes_updated_at;
