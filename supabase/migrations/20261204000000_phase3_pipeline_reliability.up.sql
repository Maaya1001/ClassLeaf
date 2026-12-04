-- =============================================================================
-- ClassLeaf Phase 3: Pipeline Reliability Migration (UP)
-- - job_pages: per-page incremental persistence + safe resume
-- - jobs.failed_pages: page numbers that could not be transcribed
-- - gemini_rate_limiter + claim_gemini_slot(): cross-job shared Gemini pacing
-- - count_pages_uploaded_since(): rolling 24h page caps (service role only)
-- =============================================================================

-- 1. jobs.failed_pages ----------------------------------------------------------
alter table public.jobs
add column if not exists failed_pages jsonb default '[]'::jsonb not null;

-- 2. job_pages ------------------------------------------------------------------
create table if not exists public.job_pages (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs(id) on delete cascade,
  image_id uuid not null references public.images(id) on delete cascade,
  page_index int not null check (page_index >= 0),
  status text not null default 'queued'
    check (status in ('queued', 'processing', 'done', 'failed')),
  result jsonb,
  error text,
  attempts int not null default 0,
  created_at timestamptz default now() not null,
  updated_at timestamptz default now() not null,
  unique (job_id, page_index),
  unique (job_id, image_id)
);

create index if not exists job_pages_job_id_page_index_idx
  on public.job_pages (job_id, page_index);

create or replace function public.update_job_pages_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists trigger_job_pages_updated_at on public.job_pages;
create trigger trigger_job_pages_updated_at
before update on public.job_pages
for each row
execute function public.update_job_pages_updated_at();

-- Owner-only RLS through jobs.notebook_id (same is_notebook_owner pattern as jobs)
alter table public.job_pages enable row level security;

drop policy if exists "job_pages_owner_all" on public.job_pages;
create policy "job_pages_owner_all"
  on public.job_pages for all
  using (
    exists (
      select 1 from public.jobs j
      where j.id = job_pages.job_id
        and public.is_notebook_owner(j.notebook_id)
    )
  )
  with check (
    exists (
      select 1 from public.jobs j
      where j.id = job_pages.job_id
        and public.is_notebook_owner(j.notebook_id)
    )
  );

-- 3. Shared Gemini rate limiter --------------------------------------------------
-- Single row holding the next free call-start time for the whole project.
-- RLS enabled with NO policies: only the service role (bypasses RLS) can touch it.
create table if not exists public.gemini_rate_limiter (
  id int primary key default 1 check (id = 1),
  next_slot_at timestamptz not null default now()
);

insert into public.gemini_rate_limiter (id, next_slot_at)
values (1, now())
on conflict (id) do nothing;

alter table public.gemini_rate_limiter enable row level security;

-- Atomically reserves the next call slot and returns how many ms the caller must
-- wait before starting its Gemini request. The UPDATE row lock serializes
-- concurrent callers across all server instances.
create or replace function public.claim_gemini_slot(p_min_interval_ms int)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_slot timestamptz;
begin
  update public.gemini_rate_limiter
  set next_slot_at = greatest(next_slot_at, now())
    + make_interval(secs => greatest(p_min_interval_ms, 0) / 1000.0)
  where id = 1
  returning next_slot_at - make_interval(secs => greatest(p_min_interval_ms, 0) / 1000.0)
  into v_slot;

  if v_slot is null then
    insert into public.gemini_rate_limiter (id, next_slot_at)
    values (1, now() + make_interval(secs => greatest(p_min_interval_ms, 0) / 1000.0))
    on conflict (id) do update set next_slot_at = excluded.next_slot_at;
    return 0;
  end if;

  return greatest(0, ceil(extract(epoch from (v_slot - now())) * 1000))::int;
end;
$$;

revoke all on function public.claim_gemini_slot(int) from public, anon, authenticated;
grant execute on function public.claim_gemini_slot(int) to service_role;

-- 4. Rolling page counts for upload caps -----------------------------------------
-- Counts images created since p_since; scoped to one owner when p_owner_id is set.
-- Service role only, so users cannot probe other users' counts.
create or replace function public.count_pages_uploaded_since(
  p_since timestamptz,
  p_owner_id uuid default null
)
returns int
language sql
security definer
set search_path = public
stable
as $$
  select count(*)::int
  from public.images i
  join public.notes n on n.id = i.note_id
  join public.notebooks nb on nb.id = n.notebook_id
  where i.created_at >= p_since
    and (p_owner_id is null or nb.owner_id = p_owner_id);
$$;

revoke all on function public.count_pages_uploaded_since(timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.count_pages_uploaded_since(timestamptz, uuid) to service_role;
