/**
 * End-to-end smoke test against a running ClassLeaf (local or production).
 *
 *   npx tsx scripts/smoke.ts                      # http://localhost:3000
 *   SMOKE_BASE_URL=https://notes.example.com npx tsx scripts/smoke.ts
 *
 * Steps: signup → login → create notebook → upload → AI processing → review page
 *        → public page hidden while draft → publish → public view + photo
 *        → unpublish → public page gone → clean up the note.
 *
 * Accounts:
 *   SMOKE_EMAIL / SMOKE_PASSWORD  an existing, confirmed account used for the flow.
 *   SMOKE_SIGNUP_EMAIL            optional address template for the signup step;
 *                                 "{n}" is replaced with a unique number, e.g.
 *                                 "you+smoke{n}@gmail.com". If signup returns a
 *                                 session (email confirmation off), that new
 *                                 account is used for the rest of the flow.
 *
 * With email confirmation on, the first signup saves its account to
 * .env.smoke.local; confirm the email once, and later runs sign in with it.
 *
 * Each run makes one notebook named "Smoke test <n>" (there is no notebook
 * delete yet) and one note, which is deleted at the end. It calls Gemini once.
 */
import fs from 'node:fs';
import sharp from 'sharp';

// Test account saved by an earlier signup (gitignored; never commit it).
const ACCOUNT_FILE = '.env.smoke.local';
if (fs.existsSync(ACCOUNT_FILE)) {
  for (const line of fs.readFileSync(ACCOUNT_FILE, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(SMOKE_[A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

const BASE = (process.env.SMOKE_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const RUN = Date.now().toString(36);
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 300_000);

// ---------------------------------------------------------------- tiny HTTP client with cookies
class Session {
  private cookies = new Map<string, string>();

  private store(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /max-age=0\b/i.test(a.trim())) || value === '';
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  get signedIn() {
    // Session cookies are "sb-<ref>-auth-token" or its chunks ".0", ".1"; not the PKCE verifier.
    return [...this.cookies.keys()].some((k) => /-auth-token(\.\d+)?$/.test(k));
  }

  async req(path: string, init: RequestInit & { json?: unknown } = {}) {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    if (init.method && init.method !== 'GET') headers.set('origin', BASE);
    let body = init.body;
    if (init.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(init.json);
    }
    const res = await fetch(BASE + path, { ...init, headers, body, redirect: 'manual' });
    this.store(res);
    return res;
  }
}

// ---------------------------------------------------------------- reporting
const results: { step: string; ok: boolean; detail: string; ms: number }[] = [];
class StepError extends Error {}

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t = Date.now();
  try {
    const value = await fn();
    const detail = typeof value === 'string' ? value : '';
    results.push({ step: name, ok: true, detail, ms: Date.now() - t });
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    return value;
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    results.push({ step: name, ok: false, detail, ms: Date.now() - t });
    console.log(`  ✗ ${name} — ${detail}`);
    throw new StepError(detail);
  }
}

function expect(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(what: string, fn: () => Promise<T | null>, timeoutMs: number, everyMs = 1500): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

// ---------------------------------------------------------------- server action discovery
/** Finds a server action id by its export name in the page's client chunks. */
async function findActionId(s: Session, pagePath: string, name: string): Promise<string> {
  const html = await (await s.req(pagePath)).text();
  const chunks = [...new Set([...html.matchAll(/\/_next\/static\/chunks\/[^"'\s]+\.js/g)].map((m) => m[0]))];
  const re = new RegExp(`\\("([0-9a-f]{40,})",[^)]*?"${name}"\\)`);
  for (const c of chunks) {
    const js = await (await fetch(BASE + c)).text();
    const m = js.match(re);
    if (m) return m[1];
  }
  throw new Error(`could not find server action ${name} on ${pagePath}`);
}

async function callAction(s: Session, pagePath: string, actionId: string, arg: unknown) {
  const res = await s.req(pagePath, {
    method: 'POST',
    headers: { 'next-action': actionId, accept: 'text/x-component', 'content-type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify([arg]),
  });
  const text = await res.text();
  expect(res.ok, `action returned HTTP ${res.status}`);
  return text;
}

// ---------------------------------------------------------------- test image
async function samplePage(): Promise<Buffer> {
  const lines = [
    'Smoke test lecture notes',
    'A parser builds a parse tree',
    'for strings in the grammar.',
    'First(A) = First(B) U First(C)',
  ];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="1000">
    <rect width="100%" height="100%" fill="#fbf8ef"/>
    ${Array.from({ length: 14 }, (_, i) => `<line x1="60" x2="1340" y1="${130 + i * 62}" y2="${130 + i * 62}" stroke="#b9cbe0" stroke-width="2"/>`).join('')}
    ${lines.map((l, i) => `<text x="90" y="${180 + i * 124}" font-family="Segoe Print, Comic Sans MS, cursive" font-size="58" fill="#1c2a55">${l}</text>`).join('')}
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
}

// ---------------------------------------------------------------- the flow
async function main() {
  console.log(`ClassLeaf smoke test → ${BASE} (run ${RUN})\n`);
  const s = new Session();
  let username = '';

  await step('site is up', async () => {
    const res = await fetch(BASE + '/');
    expect(res.status === 200, `home page returned ${res.status}`);
    const h = res.headers;
    expect(h.get('x-frame-options') === 'DENY', 'security headers missing (X-Frame-Options)');
    return 'home 200, security headers present';
  });

  await step('signup', async () => {
    const template = process.env.SMOKE_SIGNUP_EMAIL;
    if (!template) return 'skipped (set SMOKE_SIGNUP_EMAIL to test account creation)';
    const n = `${Date.now()}`.slice(-7);
    const email = template.replace('{n}', n);
    const user = `smoke-${n}`;
    const check = await s.req('/api/auth/check-username', { method: 'POST', json: { username: user } });
    expect(check.ok && (await check.json()).available === true, 'new username not reported as available');
    const password = `Smoke-${RUN}-${n}!`;
    const res = await s.req('/api/auth/signup', {
      method: 'POST',
      json: { email, password, username: user },
    });
    const body = await res.json().catch(() => ({}));
    expect(res.status === 201, `signup returned ${res.status}: ${body.error ?? ''}`);
    if (s.signedIn) {
      username = user;
      return `created @${user} and signed in (no email confirmation)`;
    }
    if (!process.env.SMOKE_EMAIL) {
      fs.writeFileSync(ACCOUNT_FILE, `SMOKE_EMAIL=${email}\nSMOKE_PASSWORD=${password}\n`);
      process.env.SMOKE_EMAIL = email;
      process.env.SMOKE_PASSWORD = password;
      return `created @${user}; confirm the email sent to ${email}, then run again (saved to ${ACCOUNT_FILE})`;
    }
    return `created @${user} (needs email confirmation); continuing with the saved account`;
  });

  if (!s.signedIn) {
    await step('login', async () => {
      const email = process.env.SMOKE_EMAIL;
      const password = process.env.SMOKE_PASSWORD;
      expect(email && password, 'set SMOKE_EMAIL and SMOKE_PASSWORD for an existing confirmed account');
      const bad = await s.req('/api/auth/login', { method: 'POST', json: { email, password: password + 'x' } });
      expect(bad.status === 401, `wrong password should be 401, got ${bad.status}`);
      const res = await s.req('/api/auth/login', { method: 'POST', json: { email, password } });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))).error ?? '';
        throw new Error(`login returned ${res.status}${err ? `: ${err}` : ''}${/confirm/i.test(err) ? ' — click the link in the confirmation email, then run again' : ''}`);
      }
      expect(s.signedIn, 'login did not set a session cookie');
      return 'signed in';
    });
  }

  await step('dashboard requires sign-in', async () => {
    const anon = await fetch(BASE + '/dashboard', { redirect: 'manual' });
    expect(anon.status >= 300 && anon.status < 400, `signed-out /dashboard returned ${anon.status}`);
    const res = await s.req('/dashboard');
    expect(res.status === 200, `signed-in /dashboard returned ${res.status}`);
    const html = await res.text();
    const m = html.match(/@(?:<!-- -->)?([a-z0-9]+(?:-[a-z0-9]+)*)</);
    if (!username && m) username = m[1];
    expect(username, 'could not read username from dashboard');
    return `@${username}`;
  });

  const nbSlug = `smoke-test-${RUN}`;
  const notebookId = await step('create notebook', async () => {
    const res = await s.req('/api/notebooks', {
      method: 'POST',
      json: { title: `Smoke test ${RUN}`, slug: nbSlug, description: 'Created by scripts/smoke.ts' },
    });
    const body = await res.json();
    expect(res.status === 201, `create returned ${res.status}: ${body.error ?? ''}`);
    return body.notebook.id as string;
  });

  const title = `Smoke note ${RUN}`;
  const { jobId, noteId } = await step('upload photo', async () => {
    const form = new FormData();
    form.set('notebookId', notebookId);
    form.set('title', title);
    form.append('images', new Blob([new Uint8Array(await samplePage())], { type: 'image/jpeg' }), 'page-1.jpg');
    const res = await s.req('/api/upload', { method: 'POST', body: form });
    const body = await res.json();
    expect(res.status === 201, `upload returned ${res.status}: ${body.error ?? ''}`);
    return { jobId: body.jobId as string, noteId: body.noteId as string };
  });

  await step('AI processing to draft', async () => {
    const end = Date.now() + TIMEOUT_MS;
    while (Date.now() < end) {
      const res = await s.req(`/api/jobs/${jobId}/process`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (data.status === 'draft_ready') return 'draft ready';
      if (!res.ok && res.status !== 409) throw new Error(`process returned ${res.status}: ${data.error ?? ''}`);
      if (data.status === 'failed') throw new Error(`job failed: ${data.error ?? ''}`);
      const job = await (await s.req(`/api/jobs/${jobId}`)).json();
      if (job.status === 'draft_ready') return 'draft ready';
      if (job.status === 'failed') throw new Error(`job failed: ${job.error ?? ''}`);
      await sleep(job.status === 'resumable' ? 500 : 3000);
    }
    throw new Error('timed out');
  });

  const reviewPath = `/dashboard/${nbSlug}/${noteId}`;
  await step('review page', async () => {
    const res = await s.req(reviewPath);
    expect(res.status === 200, `review page returned ${res.status}`);
    const html = await res.text();
    expect(html.includes(title), 'review page does not show the note title');
    return 'loads with the note';
  });

  const publicNotebook = `/${username}/${nbSlug}`;
  await step('draft is hidden from the public', async () => {
    const res = await fetch(BASE + publicNotebook);
    expect(res.status === 404, `public notebook should be 404 while draft, got ${res.status}`);
    return '404 as expected';
  });

  const publishId = await findActionId(s, reviewPath, 'publishNoteAction');
  const unpublishId = await findActionId(s, reviewPath, 'unpublishNoteAction');

  let notePath = '';
  await step('publish', async () => {
    // Publishing sends title + content exactly like the Publish button does.
    const text = await callAction(s, reviewPath, publishId, {
      noteId,
      title,
      content: await storedContent(s, reviewPath),
      confirmUnresolved: true,
    });
    expect(text.includes('"ok":true'), `publish failed: ${text.slice(0, 200)}`);
    const m = text.match(/"notePublicPath":"([^"]+)"/);
    notePath = m?.[1] ?? '';
    return notePath ? `published at ${notePath}` : 'published';
  });

  await step('public view', async () => {
    const html = await poll(
      'note on public page',
      async () => {
        const res = await fetch(BASE + publicNotebook);
        if (res.status !== 200) return null;
        const t = await res.text();
        return t.includes(title) ? t : null;
      },
      30_000
    );
    expect(/<meta name="robots" content="noindex/.test(html), 'robots noindex missing');
    if (notePath) {
      const n = await fetch(BASE + notePath);
      expect(n.status === 200, `note page returned ${n.status}`);
    }
    const img = html.match(/\/api\/img\/[0-9a-f-]{36}/)?.[0];
    expect(img, 'no original photo link on the public page');
    const r = await fetch(BASE + img, { redirect: 'manual' });
    expect(r.status === 302, `photo link returned ${r.status}`);
    return 'notebook, note page and photo load';
  });

  await step('unpublish', async () => {
    const text = await callAction(s, reviewPath, unpublishId, { noteId });
    expect(text.includes('"ok":true'), `unpublish failed: ${text.slice(0, 200)}`);
    await poll('public page to disappear', async () => ((await fetch(BASE + publicNotebook)).status === 404 ? true : null), 30_000);
    if (notePath) expect((await fetch(BASE + notePath)).status === 404, 'note page still visible');
    return 'public pages return 404';
  });

  await step('clean up note', async () => {
    const res = await s.req(`/api/notes/${noteId}/delete`, { method: 'POST' });
    expect(res.ok, `delete returned ${res.status}`);
    return `deleted (notebook "${nbSlug}" kept)`;
  });
}

/** Reads the note's saved markdown from the review page's serialized props. */
async function storedContent(s: Session, reviewPath: string): Promise<string> {
  const html = await (await s.req(reviewPath)).text();
  // RSC payload strings are JSON-escaped inside self.__next_f.push([1,"..."]) calls.
  const chunks = [...html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)].map((m) => JSON.parse(`"${m[1]}"`)).join('');
  const m = chunks.match(/"initialContent":("(?:[^"\\]|\\.)*")/);
  expect(m, 'could not read the draft content from the review page');
  return JSON.parse(m[1]);
}

main()
  .catch((e) => {
    if (!(e instanceof StepError)) console.error(e);
  })
  .finally(() => {
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\nSmoke test: ${results.length - failed}/${results.length} steps passed${failed ? ' — FAILED' : ''}.`);
    process.exit(failed ? 1 : 0);
  });
