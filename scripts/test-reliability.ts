/**
 * Reliability, quota, and env-validation tests (mocked Supabase + Gemini).
 *
 * Covers:
 *  - Item 1: per-page persistence, partial failure, double-run safety, time-budget resume
 *  - Item 2: rolling 24h per-user/global page caps + up-front upload rejection
 *  - Item 3: startup environment validation
 *  - Item 4: cross-job shared Gemini pacer
 */
import { randomUUID } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../src/lib/supabase/types';
import {
  runPipelineJob,
  type PipelineDeps,
} from '../src/lib/pipeline/orchestrator';
import type { ExtractionResult, ExtractedLine } from '../src/lib/pipeline/extract';
import type { PreprocessResult } from '../src/lib/pipeline/preprocess';
import type { QualityGateResult } from '../src/lib/pipeline/qualityGate';
import { GeminiPipelineError } from '../src/lib/pipeline/gemini';
import {
  checkDailyPageCaps,
  createSupabasePageCapCounters,
  ROLLING_WINDOW_MS,
  type PageCapCounters,
} from '../src/lib/limits';
import { handleUploadRequest } from '../src/lib/upload/handleUpload';
import { validateRuntimeEnv, EnvValidationError } from '../src/lib/env';
import { createSharedGeminiPacer, createJobCallPacer } from '../src/lib/pipeline/rateLimiter';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✓ ${message}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${message}`);
    failed++;
  }
}

// =============================================================================
// Minimal in-memory Supabase mock (only what the code under test uses)
// =============================================================================
type Row = Record<string, unknown>;
type Filter = { kind: 'eq' | 'in' | 'gte'; col: string; val: unknown };

class MockDb {
  tables: Record<string, Row[]> = {};
  storageUploads: string[] = [];
  rpcHandlers: Record<string, (args: Record<string, unknown>) => unknown> = {};
  user: { id: string; email: string } | null = null;

  table(name: string): Row[] {
    if (!this.tables[name]) this.tables[name] = [];
    return this.tables[name];
  }

  client(): SupabaseClient<Database> {
    const db: MockDb = this as MockDb;
    const api = {
      from: (table: string) => new MockQuery(db, table),
      rpc: async (name: string, args: Record<string, unknown>) => {
        const handler = db.rpcHandlers[name];
        if (!handler) return { data: null, error: { message: `rpc ${name} missing` } };
        return { data: handler(args), error: null };
      },
      auth: {
        getUser: async () => ({ data: { user: db.user }, error: null }),
      },
      storage: {
        from: () => ({
          download: async (path: string) => ({
            data: { arrayBuffer: async () => new TextEncoder().encode(path).buffer },
            error: null,
          }),
          upload: async (path: string) => {
            db.storageUploads.push(path);
            return { data: { path }, error: null };
          },
        }),
      },
    };
    return api as unknown as SupabaseClient<Database>;
  }
}

class MockQuery implements PromiseLike<{ data: unknown; error: unknown; count?: number | null }> {
  private op: 'select' | 'update' | 'insert' | 'upsert' = 'select';
  private filters: Filter[] = [];
  private orderCol: string | null = null;
  private ascending = true;
  private limitN: number | null = null;
  private payload: Row | Row[] | null = null;
  private returning = false;
  private headCount = false;
  private singleMode: 'single' | 'maybe' | null = null;
  private upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};

  constructor(private db: MockDb, private tableName: string) {}

  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (this.op === 'select') {
      this.headCount = Boolean(opts?.head);
    } else {
      this.returning = true;
    }
    return this;
  }
  update(payload: Row) {
    this.op = 'update';
    this.payload = payload;
    return this;
  }
  insert(rows: Row | Row[]) {
    this.op = 'insert';
    this.payload = rows;
    return this;
  }
  upsert(rows: Row | Row[], opts: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
    this.op = 'upsert';
    this.payload = rows;
    this.upsertOpts = opts;
    return this;
  }
  eq(col: string, val: unknown) {
    this.filters.push({ kind: 'eq', col, val });
    return this;
  }
  in(col: string, val: unknown[]) {
    this.filters.push({ kind: 'in', col, val });
    return this;
  }
  gte(col: string, val: unknown) {
    this.filters.push({ kind: 'gte', col, val });
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) {
    this.orderCol = col;
    this.ascending = opts?.ascending ?? true;
    return this;
  }
  limit(n: number) {
    this.limitN = n;
    return this;
  }
  single() {
    this.singleMode = 'single';
    return this;
  }
  maybeSingle() {
    this.singleMode = 'maybe';
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every((f) => {
      const v = row[f.col];
      if (f.kind === 'eq') return v === f.val;
      if (f.kind === 'in') return (f.val as unknown[]).includes(v);
      return String(v) >= String(f.val);
    });
  }

  private withDefaults(row: Row): Row {
    const nowIso = new Date().toISOString();
    const base: Row = { id: randomUUID(), created_at: nowIso, updated_at: nowIso };
    if (this.tableName === 'job_pages') {
      Object.assign(base, { status: 'queued', attempts: 0, result: null, error: null });
    }
    return { ...base, ...row };
  }

  private execute(): { data: unknown; error: unknown; count?: number | null } {
    const rows = this.db.table(this.tableName);
    let out: Row[] = [];

    if (this.op === 'select') {
      // Return copies, like a real database round trip
      out = rows.filter((r) => this.matches(r)).map((r) => ({ ...r }));
      if (this.orderCol) {
        const c = this.orderCol;
        out = [...out].sort((a, b) =>
          (a[c] as number | string) < (b[c] as number | string) ? -1 : (a[c] as number | string) > (b[c] as number | string) ? 1 : 0
        );
        if (!this.ascending) out.reverse();
      }
      if (this.limitN !== null) out = out.slice(0, this.limitN);
      if (this.headCount) return { data: null, error: null, count: out.length };
    } else if (this.op === 'update') {
      out = rows.filter((r) => this.matches(r));
      for (const r of out) {
        Object.assign(r, this.payload as Row);
        if (this.tableName === 'job_pages') r.updated_at = new Date().toISOString();
      }
      out = out.map((r) => ({ ...r }));
      if (!this.returning) return { data: null, error: null };
    } else {
      const incoming = Array.isArray(this.payload) ? this.payload : [this.payload as Row];
      const conflictCols = this.upsertOpts.onConflict?.split(',').map((c) => c.trim()) ?? [];
      for (const raw of incoming) {
        if (this.op === 'upsert' && conflictCols.length > 0) {
          const existing = rows.find((r) => conflictCols.every((c) => r[c] === raw[c]));
          if (existing) {
            if (!this.upsertOpts.ignoreDuplicates) Object.assign(existing, raw);
            continue;
          }
        }
        const row = this.withDefaults(raw);
        rows.push(row);
        out.push({ ...row });
      }
      if (!this.returning) return { data: null, error: null };
    }

    if (this.singleMode) {
      if (out.length === 0) {
        return this.singleMode === 'single'
          ? { data: null, error: { message: 'No rows found' } }
          : { data: null, error: null };
      }
      return { data: out[0], error: null };
    }
    return { data: out, error: null };
  }

  then<R1 = { data: unknown; error: unknown }, R2 = never>(
    onfulfilled?: ((value: { data: unknown; error: unknown; count?: number | null }) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null
  ): PromiseLike<R1 | R2> {
    return Promise.resolve()
      .then(() => this.execute())
      .then(onfulfilled, onrejected);
  }
}

// =============================================================================
// Pipeline fixtures
// =============================================================================
const JOB_ID = 'job-1';
const NOTE_ID = 'note-1';

function seedJob(db: MockDb, pageCount: number) {
  db.table('notes').push({ id: NOTE_ID, title: 'Thermodynamics', notebook_id: 'nb-1' });
  db.table('jobs').push({
    id: JOB_ID,
    notebook_id: 'nb-1',
    note_id: NOTE_ID,
    status: 'queued',
    stage: 'queued',
    error: null,
    log: [],
    failed_pages: [],
    updated_at: new Date().toISOString(),
  });
  // Insert images out of order to prove page order follows order_index
  for (let i = pageCount - 1; i >= 0; i--) {
    db.table('images').push({
      id: `img-${i + 1}`,
      note_id: NOTE_ID,
      storage_path: `page-${i + 1}`,
      order_index: i,
      quality_status: 'passed',
    });
  }
}

interface FakeGemini {
  deps: PipelineDeps;
  extractCalls: string[];
  cleanCalls: number;
  hooks: { onExtract?: (page: string) => void };
}

function makeFakeGemini(options: {
  failPages?: Set<string>;
  clock?: { now: number; perExtractMs: number };
} = {}): FakeGemini {
  const fake: FakeGemini = { deps: {}, extractCalls: [], cleanCalls: 0, hooks: {} };

  fake.deps = {
    pipelineMode: 'separate',
    fallbackModel: 'fallback-model',
    retryBaseDelayMs: 0,
    callTimeoutMs: 5000,
    pacer: { waitForSlot: async () => 0 },
    now: options.clock ? () => options.clock!.now : undefined,
    preprocessImage: async (buf: Buffer) =>
      ({ buffer: buf, width: 10, height: 10, format: 'jpeg', originalSize: buf.length, processedSize: buf.length }) as PreprocessResult,
    assessImageQuality: async () =>
      ({ passed: true, qualityStatus: 'passed', blurScore: 500, brightness: 120 }) as QualityGateResult,
    extractText: async (buf: Buffer): Promise<ExtractionResult> => {
      const page = buf.toString();
      fake.extractCalls.push(page);
      fake.hooks.onExtract?.(page);
      if (options.clock) options.clock.now += options.clock.perExtractMs;
      if (options.failPages?.has(page)) {
        throw new GeminiPipelineError('Gemini vision extraction failed: bad request (HTTP 400)', 400);
      }
      const lines: ExtractedLine[] = [{ text: `Content of ${page}`, uncertainWords: [] }];
      return { lines, rawText: lines[0].text };
    },
    cleanAndStructure: async (lines: ExtractedLine[]) => {
      fake.cleanCalls++;
      return { markdown: lines.map((l) => l.text).join('\n'), model: 'primary-model' };
    },
  };
  return fake;
}

function pageRows(db: MockDb) {
  return db
    .table('job_pages')
    .filter((p) => p.job_id === JOB_ID)
    .sort((a, b) => (a.page_index as number) - (b.page_index as number));
}

function job(db: MockDb) {
  return db.table('jobs').find((j) => j.id === JOB_ID)!;
}

function note(db: MockDb) {
  return db.table('notes').find((n) => n.id === NOTE_ID)!;
}

async function runTests() {
  console.log('\n--- Running Reliability, Quota & Env Tests ---\n');

  // ---------------------------------------------------------------------------
  console.log('1. Per-page persistence: all pages succeed');
  // ---------------------------------------------------------------------------
  {
    const db = new MockDb();
    seedJob(db, 3);
    const fake = makeFakeGemini();
    const persistedBeforeNext: boolean[] = [];
    fake.hooks.onExtract = (page) => {
      const idx = Number(page.split('-')[1]) - 1;
      if (idx > 0) persistedBeforeNext.push(pageRows(db)[idx - 1].status === 'done');
    };

    const result = await runPipelineJob({ jobId: JOB_ID, noteId: NOTE_ID, supabase: db.client(), deps: fake.deps });
    const pages = pageRows(db);
    const content = String(note(db).content);

    assert(result.status === 'draft_ready' && result.success, `Run returns draft_ready (got ${result.status})`);
    assert(pages.length === 3 && pages.every((p) => p.status === 'done'), 'One job_pages row per image, all done');
    assert(pages.map((p) => p.image_id).join(',') === 'img-1,img-2,img-3', 'job_pages ordered by images.order_index');
    assert(persistedBeforeNext.length === 2 && persistedBeforeNext.every(Boolean), 'Each page is persisted as done BEFORE the next page starts');
    assert(fake.cleanCalls === 3, 'Separate mode runs cleanAndStructure once per page');
    assert(
      content.indexOf('Content of page-1') < content.indexOf('Content of page-2') &&
        content.indexOf('Content of page-2') < content.indexOf('Content of page-3'),
      'Assembled note content keeps page order'
    );
    assert(job(db).status === 'draft_ready' && Array.isArray(job(db).failed_pages) && (job(db).failed_pages as unknown[]).length === 0, 'Job draft_ready with empty failed_pages');
  }

  // ---------------------------------------------------------------------------
  console.log('\n2. Middle page fails permanently; neighbours preserved in order');
  // ---------------------------------------------------------------------------
  {
    const db = new MockDb();
    seedJob(db, 3);
    const fake = makeFakeGemini({ failPages: new Set(['page-2']) });
    const result = await runPipelineJob({ jobId: JOB_ID, noteId: NOTE_ID, supabase: db.client(), deps: fake.deps });
    const pages = pageRows(db);
    const content = String(note(db).content);
    const logText = JSON.stringify(job(db).log);

    assert(result.status === 'draft_ready', `Partial success still produces draft_ready (got ${result.status})`);
    assert(JSON.stringify(result.failedPages) === '[2]', `failedPages = [2] (got ${JSON.stringify(result.failedPages)})`);
    assert(pages[0].status === 'done' && pages[1].status === 'failed' && pages[2].status === 'done', 'Page 2 failed; pages 1 and 3 done');
    assert(fake.extractCalls.includes('page-3'), 'Processing continued with page 3 after page 2 failed');
    assert(
      content.includes('Content of page-1') && content.includes('Content of page-3') && !content.includes('page-2') &&
        content.indexOf('page-1') < content.indexOf('page-3'),
      'Draft keeps pages 1 and 3 in order and omits page 2'
    );
    assert(JSON.stringify(job(db).failed_pages) === '[2]', 'jobs.failed_pages records page 2');
    assert(logText.includes('Page 2 could not be read'), 'jobs.log records the skipped page');
    const pageError = String(pages[1].error);
    assert(pageError.length > 0 && !pageError.includes('HTTP 400') && !pageError.includes('{'), `Page error is short and sanitized ("${pageError}")`);
    assert(fake.extractCalls.filter((p) => p === 'page-2').length === 1, 'Permanent HTTP 400 is not retried and does not use the fallback model');
  }

  // ---------------------------------------------------------------------------
  console.log('\n3. All pages fail -> job failed with friendly error');
  // ---------------------------------------------------------------------------
  {
    const db = new MockDb();
    seedJob(db, 2);
    const fake = makeFakeGemini({ failPages: new Set(['page-1', 'page-2']) });
    const result = await runPipelineJob({ jobId: JOB_ID, noteId: NOTE_ID, supabase: db.client(), deps: fake.deps });
    assert(result.status === 'failed' && !result.success, 'Result is failed');
    assert(job(db).status === 'failed' && String(job(db).error).includes('Please try again'), 'jobs.status failed with friendly error copy');
  }

  // ---------------------------------------------------------------------------
  console.log('\n4. Double-running the processor skips done pages');
  // ---------------------------------------------------------------------------
  {
    const db = new MockDb();
    seedJob(db, 3);
    const fake = makeFakeGemini();
    await runPipelineJob({ jobId: JOB_ID, noteId: NOTE_ID, supabase: db.client(), deps: fake.deps });
    const callsAfterFirst = fake.extractCalls.length;
    const second = await runPipelineJob({ jobId: JOB_ID, noteId: NOTE_ID, supabase: db.client(), deps: fake.deps });
    assert(callsAfterFirst === 3 && fake.extractCalls.length === 3, 'Sequential re-run makes no new Gemini calls for done pages');
    assert(second.status === 'draft_ready', 'Re-run reassembles the same draft');

    // Concurrent runs racing over the same queued pages
    const db2 = new MockDb();
    seedJob(db2, 4);
    const fake2 = makeFakeGemini();
    const [a, b] = await Promise.all([
      runPipelineJob({ jobId: JOB_ID, noteId: NOTE_ID, supabase: db2.client(), deps: fake2.deps }),
      runPipelineJob({ jobId: JOB_ID, noteId: NOTE_ID, supabase: db2.client(), deps: fake2.deps }),
    ]);
    const perPage = ['page-1', 'page-2', 'page-3', 'page-4'].map((p) => fake2.extractCalls.filter((c) => c === p).length);
    assert(perPage.every((n) => n === 1), `Two concurrent runs process each page exactly once (calls per page: ${perPage.join(',')})`);
    assert(pageRows(db2).length === 4, 'Concurrent first runs create exactly one job_pages row per image');
    assert([a.status, b.status].includes('draft_ready'), `At least one concurrent run assembles the draft (${a.status}, ${b.status})`);
    assert(job(db2).status === 'draft_ready', 'Job ends draft_ready');
  }

  // ---------------------------------------------------------------------------
  console.log('\n5. Time budget stop leaves remaining pages queued and resumable');
  // ---------------------------------------------------------------------------
  {
    const db = new MockDb();
    seedJob(db, 3);
    const clock = { now: Date.now(), perExtractMs: 60_000 };
    const fake = makeFakeGemini({ clock });
    const first = await runPipelineJob({
      jobId: JOB_ID,
      noteId: NOTE_ID,
      supabase: db.client(),
      startedAtMs: clock.now,
      timeBudgetMs: 100_000,
      deps: fake.deps,
    });
    const afterFirst = pageRows(db).map((p) => p.status);
    assert(first.status === 'resumable', `First run stops with status resumable (got ${first.status})`);
    assert(JSON.stringify(afterFirst) === '["done","done","queued"]', `Pages after budget stop: ${JSON.stringify(afterFirst)}`);
    assert(job(db).status === 'queued', 'Job left queued (resumable) rather than failed');
    assert(note(db).content === undefined, 'Note is not assembled until all pages are finished');

    clock.now = Date.now();
    const resumed = await runPipelineJob({
      jobId: JOB_ID,
      noteId: NOTE_ID,
      supabase: db.client(),
      startedAtMs: clock.now,
      timeBudgetMs: 100_000,
      deps: fake.deps,
    });
    assert(resumed.status === 'draft_ready', `Resume run completes the job (got ${resumed.status})`);
    assert(fake.extractCalls.join(',') === 'page-1,page-2,page-3', 'Resume only processes the remaining page');
    const content = String(note(db).content);
    assert(content.indexOf('page-1') < content.indexOf('page-2') && content.indexOf('page-2') < content.indexOf('page-3'), 'Resumed draft contains all pages in order');
  }

  {
    // Hard limit reached mid-page: page goes back to queued without consuming an attempt
    const db = new MockDb();
    seedJob(db, 2);
    const fake = makeFakeGemini();
    const result = await runPipelineJob({
      jobId: JOB_ID,
      noteId: NOTE_ID,
      supabase: db.client(),
      startedAtMs: Date.now(),
      timeBudgetMs: 100_000,
      hardLimitMs: 1_000,
      deps: fake.deps,
    });
    const pages = pageRows(db);
    assert(result.status === 'resumable', 'Hard limit before a Gemini call -> resumable');
    assert(pages[0].status === 'queued' && pages[0].attempts === 0, 'Interrupted page returned to queued with attempts unchanged');
    assert(fake.extractCalls.length === 0, 'No Gemini call started without enough time left');
  }

  {
    // A page stuck in 'processing' from a crashed run is reclaimed once stale
    const db = new MockDb();
    seedJob(db, 1);
    const fake = makeFakeGemini();
    await runPipelineJob({ jobId: JOB_ID, noteId: NOTE_ID, supabase: db.client(), startedAtMs: Date.now(), hardLimitMs: 1_000, deps: fake.deps });
    const stuck = pageRows(db)[0];
    stuck.status = 'processing';
    stuck.attempts = 1;
    stuck.updated_at = new Date(Date.now() - 10 * 60_000).toISOString();
    const result = await runPipelineJob({ jobId: JOB_ID, noteId: NOTE_ID, supabase: db.client(), deps: fake.deps });
    assert(result.status === 'draft_ready' && pageRows(db)[0].status === 'done', 'Stale processing page is reclaimed and finished');
  }

  // ---------------------------------------------------------------------------
  console.log('\n6. Rolling 24h page caps');
  // ---------------------------------------------------------------------------
  {
    const fixedCounters = (user: number, global: number): PageCapCounters => ({
      countUserPagesSince: async () => user,
      countGlobalPagesSince: async () => global,
    });
    const caps = { maxPagesPerUserPerDay: 30, globalDailyPageCap: 200 };

    const atUserCap = await checkDailyPageCaps({ userId: 'u', incomingPages: 5, counters: fixedCounters(25, 0), ...caps });
    const overUserCap = await checkDailyPageCaps({ userId: 'u', incomingPages: 6, counters: fixedCounters(25, 0), ...caps });
    assert(atUserCap.allowed, 'Per-user: 25 used + 5 incoming = 30 is allowed');
    assert(!overUserCap.allowed && /only 5 of your 30/.test(overUserCap.error ?? ''), `Per-user: 25 + 6 rejected with remaining count ("${overUserCap.error}")`);

    const userFull = await checkDailyPageCaps({ userId: 'u', incomingPages: 1, counters: fixedCounters(30, 0), ...caps });
    assert(!userFull.allowed && /try again tomorrow/i.test(userFull.error ?? ''), 'Per-user: cap fully used -> "try again tomorrow"');

    const atGlobalCap = await checkDailyPageCaps({ userId: 'u', incomingPages: 5, counters: fixedCounters(0, 195), ...caps });
    const overGlobalCap = await checkDailyPageCaps({ userId: 'u', incomingPages: 5, counters: fixedCounters(0, 196), ...caps });
    assert(atGlobalCap.allowed, 'Global: 195 + 5 = 200 is allowed');
    assert(!overGlobalCap.allowed && /daily processing capacity/.test(overGlobalCap.error ?? ''), 'Global: 196 + 5 rejected');

    // Rolling window cutoff via the RPC-backed counters
    const now = Date.parse('2026-12-04T12:00:00.000Z');
    const images = [
      { created_at: new Date(now - ROLLING_WINDOW_MS + 60_000).toISOString(), owner: 'u' }, // inside window
      { created_at: new Date(now - ROLLING_WINDOW_MS - 60_000).toISOString(), owner: 'u' }, // just outside
      { created_at: new Date(now - 60_000).toISOString(), owner: 'other' },
    ];
    const adminDb = new MockDb();
    let lastSince = '';
    adminDb.rpcHandlers.count_pages_uploaded_since = (args) => {
      lastSince = String(args.p_since);
      return images.filter(
        (img) => img.created_at >= String(args.p_since) && (args.p_owner_id == null || img.owner === args.p_owner_id)
      ).length;
    };
    const counters = createSupabasePageCapCounters(adminDb.client());
    const userCount = await counters.countUserPagesSince('u', new Date(now - ROLLING_WINDOW_MS).toISOString());
    const globalCount = await counters.countGlobalPagesSince(new Date(now - ROLLING_WINDOW_MS).toISOString());
    assert(userCount === 1, `Rolling window: image 24h+1min old is excluded, 24h-1min old is counted (user count ${userCount})`);
    assert(globalCount === 2, `Global count spans all users inside the window (${globalCount})`);

    const windowCheck = await checkDailyPageCaps({ userId: 'u', incomingPages: 29, counters, now, ...caps });
    assert(windowCheck.allowed && lastSince === new Date(now - ROLLING_WINDOW_MS).toISOString(), 'checkDailyPageCaps queries exactly the last 24 hours');
  }

  {
    // Up-front rejection before any storage write or row insert
    const db = new MockDb();
    db.user = { id: 'user-1', email: 'student@example.com' };
    db.table('notebooks').push({ id: 'nb-1', owner_id: 'user-1' });
    const form = new FormData();
    form.append('notebookId', 'nb-1');
    form.append('title', 'Lecture 5');
    for (let i = 0; i < 3; i++) {
      form.append('images', new File([new Uint8Array([0xff, 0xd8, 0xff])], `p${i}.jpg`, { type: 'image/jpeg' }));
    }
    const request = new Request('http://localhost:3000/api/upload', { method: 'POST', body: form });
    const res = await handleUploadRequest(request, {
      supabase: db.client(),
      getPageCapCounters: () => ({
        countUserPagesSince: async () => 28,
        countGlobalPagesSince: async () => 0,
      }),
      maxPagesPerUserPerDay: 30,
      globalDailyPageCap: 200,
    });
    const body = (await res.json()) as { error?: string };
    assert(res.status === 429, `Upload over the page cap returns HTTP 429 (got ${res.status})`);
    assert(typeof body.error === 'string' && /daily pages are left/.test(body.error), `Plain-language error ("${body.error}")`);
    assert(db.storageUploads.length === 0, 'No files were written to Storage');
    assert(db.table('notes').length === 0 && db.table('jobs').length === 0 && db.table('images').length === 0, 'No note/job/image rows were created');
  }

  // ---------------------------------------------------------------------------
  console.log('\n7. Startup environment validation');
  // ---------------------------------------------------------------------------
  {
    const logged: string[] = [];
    const logger = { warn: (m: string) => logged.push(m), error: (m: string) => logged.push(m) };
    const full = {
      GEMINI_API_KEY: 'gm-secret-value',
      SUPABASE_SERVICE_ROLE_KEY: 'srk-secret-value',
      NEXT_PUBLIC_SUPABASE_URL: 'https://abc.supabase.co',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
    };

    const ok = validateRuntimeEnv(full, logger);
    assert(!ok.skipped && ok.missingRequired.length === 0, 'All required variables present -> passes');

    const aliasOk = validateRuntimeEnv(
      { ...full, SUPABASE_SERVICE_ROLE_KEY: undefined, SUPABASE_SERVICE_KEY: 'alias-secret' },
      logger
    );
    assert(aliasOk.missingRequired.length === 0, 'SUPABASE_SERVICE_KEY alias satisfies the service-role requirement');

    logged.length = 0;
    let thrown: unknown = null;
    try {
      validateRuntimeEnv({ ...full, GEMINI_API_KEY: '', SUPABASE_SERVICE_ROLE_KEY: undefined }, logger);
    } catch (err) {
      thrown = err;
    }
    assert(thrown instanceof EnvValidationError, 'Missing required variables throw EnvValidationError');
    const msg = thrown instanceof Error ? thrown.message : '';
    assert(msg.includes('GEMINI_API_KEY') && msg.includes('SUPABASE_SERVICE_ROLE_KEY'), `Error names the missing variables ("${msg}")`);
    assert(logged.some((l) => l.includes('GEMINI_API_KEY')), 'Missing variable names are logged');
    assert(!logged.join(' ').includes('secret-value') && !msg.includes('secret-value'), 'No secret values appear in logs or errors');

    logged.length = 0;
    let invalidErr: unknown = null;
    try {
      validateRuntimeEnv({ ...full, GEMINI_MIN_INTERVAL_MS: 'abc-not-a-number' }, logger);
    } catch (err) {
      invalidErr = err;
    }
    const invalidMsg = invalidErr instanceof Error ? invalidErr.message : '';
    assert(invalidMsg.includes('GEMINI_MIN_INTERVAL_MS') && !invalidMsg.includes('abc-not-a-number'), 'Invalid optional value reports its name only');

    logged.length = 0;
    const warnOnly = validateRuntimeEnv({ GEMINI_API_KEY: 'x', SUPABASE_SERVICE_ROLE_KEY: 'y' }, logger);
    assert(warnOnly.missingRecommended.length === 2 && logged.length === 1, 'Missing optional Supabase URL/anon key only warns');

    const build = validateRuntimeEnv({ NEXT_PHASE: 'phase-production-build' }, logger);
    assert(build.skipped, 'Build phase (phase-production-build) skips validation without throwing');
  }

  // ---------------------------------------------------------------------------
  console.log('\n8. Cross-job shared Gemini pacer');
  // ---------------------------------------------------------------------------
  {
    // Simulates the claim_gemini_slot RPC: one shared next-slot timestamp.
    const clockMs = 1_000_000;
    let nextSlot = 0;
    const interval = 6500;
    const claimSlot = async (minIntervalMs: number) => {
      const slot = Math.max(nextSlot, clockMs);
      nextSlot = slot + minIntervalMs;
      return slot - clockMs;
    };
    const starts: number[] = [];
    const waits: number[] = [];
    const waitFn = async (ms: number) => {
      waits.push(ms);
    };

    // Two jobs on (potentially) different instances share only the claim function
    const jobA = createSharedGeminiPacer(interval, { claimSlot, waitFn });
    const jobB = createSharedGeminiPacer(interval, { claimSlot, waitFn });
    const record = async (p: typeof jobA) => {
      const waited = await p.waitForSlot();
      starts.push(clockMs + waited);
    };
    await Promise.all([record(jobA), record(jobB), record(jobA), record(jobB)]);
    const sorted = [...starts].sort((x, y) => x - y);
    const gaps = sorted.slice(1).map((s, i) => s - sorted[i]);
    assert(gaps.every((g) => g >= interval), `Concurrent calls from two jobs are spaced >= ${interval}ms (gaps=${gaps.join(',')})`);
    assert(waits.length === 3, 'Only the first call starts immediately; the rest wait for their slot');

    let fallbackUsed = 0;
    const brokenShared = createSharedGeminiPacer(interval, {
      claimSlot: async () => {
        throw new Error('rpc unavailable');
      },
      fallbackPacer: { waitForSlot: async () => { fallbackUsed++; return 0; } },
      logger: { warn: () => {} },
    });
    await brokenShared.waitForSlot();
    assert(fallbackUsed === 1, 'Falls back to the process-wide pacer when the shared limiter is unavailable');

    // In-process pacer reserves slots so concurrent callers in one instance also queue up
    let fakeNow = 0;
    const local = createJobCallPacer(interval, async (ms) => { fakeNow += 0 * ms; }, () => fakeNow);
    const localWaits = await Promise.all([local.waitForSlot(), local.waitForSlot(), local.waitForSlot()]);
    assert(JSON.stringify(localWaits) === JSON.stringify([0, interval, interval * 2]), `Process-wide pacer queues concurrent callers (${localWaits.join(',')})`);
  }

  // ---------------------------------------------------------------------------
  console.log('\nPhase 7: diagram figures in the combined pipeline');
  // ---------------------------------------------------------------------------
  {
    const FIG_ID = '0b0a8a3e-6f1c-4d2a-9b3e-2f4c5d6e7f80';
    const runWithFigures = async (store: PipelineDeps['storePageFigures']) => {
      const db = new MockDb();
      seedJob(db, 1);
      const fake = makeFakeGemini();
      const calls: unknown[] = [];
      fake.deps.pipelineMode = 'combined';
      fake.deps.extractAndCleanPage = async () => ({
        raw_lines: [{ text: 'Kruskal Algo.', uncertainWords: [] }],
        cleaned_markdown: 'Kruskal Algo.\n\n[[figure:1]]\n\nMin Cost = 21\n\n[[figure:2]]',
        uncertain_words: [],
        figures: [
          { index: 1, box: [100, 100, 500, 900] as [number, number, number, number], caption: 'Graph A to G', rotation: 90 as const },
          { index: 2, box: [600, 100, 900, 900] as [number, number, number, number], caption: 'Tree', rotation: 0 as const },
        ],
        model: 'primary-model',
      });
      fake.deps.storePageFigures = async (_sb, params) => {
        calls.push(params);
        return store!(_sb, params);
      };
      const result = await runPipelineJob({ jobId: JOB_ID, noteId: NOTE_ID, supabase: db.client(), deps: fake.deps });
      return { db, result, calls };
    };

    const ok = await runWithFigures(async () => [{ index: 1, id: FIG_ID, caption: 'Graph A to G' }]);
    const content = String(note(ok.db).content);
    const stored = (ok.calls[0] ?? {}) as { image?: { id: string }; figures?: unknown[]; noteId?: string };
    assert(ok.result.status === 'draft_ready', 'A page with diagrams still finishes the draft');
    assert(stored.image?.id === 'img-1' && stored.figures?.length === 2 && stored.noteId === NOTE_ID, 'Figures are stored for the right page and note');
    assert(content.includes(`![Graph A to G](/api/figure/${FIG_ID})`), 'The saved figure is linked where the AI marked it');
    assert(!content.includes('[[figure'), 'A marker whose figure could not be saved is removed');
    assert(content.indexOf('Kruskal') < content.indexOf('/api/figure/') && content.indexOf('/api/figure/') < content.indexOf('Min Cost'), 'The figure stays in reading order');
    const flags = (note(ok.db).flags as { word: string }[]) ?? [];
    assert(!flags.some((f) => /graph|figure|0b0a8a3e/i.test(f.word)), 'Figure captions and ids are not flagged as changed words');
    const pageResult = pageRows(ok.db)[0].result as { figures?: { id: string }[] };
    assert(pageResult.figures?.[0]?.id === FIG_ID, 'The page result records its figures');

    const broken = await runWithFigures(async () => {
      throw new Error('storage down');
    });
    const brokenContent = String(note(broken.db).content);
    assert(broken.result.status === 'draft_ready' && !brokenContent.includes('[[figure') && brokenContent.includes('Min Cost = 21'), 'If saving figures fails, the page is kept without them');
  }

  console.log(`\n======================================================`);
  console.log(`Reliability Test Results: ${passed} passed, ${failed} failed.`);
  console.log(`======================================================\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
