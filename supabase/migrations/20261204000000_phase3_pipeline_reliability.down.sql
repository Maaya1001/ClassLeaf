-- =============================================================================
-- ClassLeaf Phase 3: Pipeline Reliability Migration (DOWN)
-- =============================================================================

drop function if exists public.count_pages_uploaded_since(timestamptz, uuid);
drop function if exists public.claim_gemini_slot(int);
drop table if exists public.gemini_rate_limiter;

drop trigger if exists trigger_job_pages_updated_at on public.job_pages;
drop function if exists public.update_job_pages_updated_at();
drop table if exists public.job_pages;

alter table public.jobs
drop column if exists failed_pages;
