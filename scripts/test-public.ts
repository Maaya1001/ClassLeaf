/**
 * Phase 5 public notebook tests: slugs, the public read model (drafts never
 * leak), the /api/img authorization, noindex, metadata, and the read-only
 * renderer.
 *
 * Run: npx tsx scripts/test-public.ts
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../src/lib/supabase/types';
import { slugifyTitle, pickUniqueSlug, isValidNoteSlug } from '../src/lib/public/slug';
import {
  fetchPublicNotebook,
  findNoteBySlug,
  isPublicUsername,
  isPublicNotebookSlug,
  publicNotebookTag,
  excerpt,
  readMinutes,
  withoutRepeatedTitle,
} from '../src/lib/public/notebook';
import { resolvePublicImage, isImageId } from '../src/lib/public/image';
import { publicMetadata, publicRobots } from '../src/lib/public/metadata';
import {
  PUBLIC_PAGES_NOINDEX,
  IMAGE_REDIRECT_MAX_AGE_SECONDS,
  IMAGE_SIGNED_URL_TTL_SECONDS,
} from '../src/lib/constants/public';
import { NoteMarkdown } from '../src/components/public/NoteMarkdown';
import { FlaggedMarkdown } from '../src/components/review/FlaggedMarkdown';
import { publishNote, unpublishNote, saveNote } from '../src/lib/review/noteMutations';

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${message}`);
  } else {
    failed++;
    console.error(`  ✗ ${message}`);
  }
}

// =============================================================================
// Mock Supabase with the real RLS rules. userId null = signed-out anon client.
//   notes: owner all; anyone SELECT published
//   notebooks: owner all; anyone SELECT if it has a published note
//   images: owner all; anyone SELECT if its note is published
//   profiles: public
// =============================================================================
type Row = Record<string, unknown>;

class FakeDb {
  userId: string | null = null;
  signed: string[] = [];
  /** Slugs that "another request" grabs right before our next write. */
  raceSlugs: string[] = [];
  tables: Record<string, Row[]> = { profiles: [], notebooks: [], notes: [], images: [] };

  private ownsNotebook(id: unknown) {
    return this.tables.notebooks.some((nb) => nb.id === id && nb.owner_id === this.userId);
  }
  canRead(table: string, row: Row): boolean {
    if (table === 'notes') return row.status === 'published' || this.ownsNotebook(row.notebook_id);
    if (table === 'notebooks')
      return row.owner_id === this.userId || this.tables.notes.some((n) => n.notebook_id === row.id && n.status === 'published');
    if (table === 'images') {
      const note = this.tables.notes.find((n) => n.id === row.note_id);
      return Boolean(note && (note.status === 'published' || this.ownsNotebook(note.notebook_id)));
    }
    return true;
  }

  client(): SupabaseClient<Database> {
    const db = this as FakeDb;
    const query = (table: string) => {
      let op: 'select' | 'update' = 'select';
      let payload: Row = {};
      const filters: ((r: Row) => boolean)[] = [];
      let single = false;
      let orderBy: { col: string; asc: boolean } | null = null;

      const run = () => {
        let visible = db.tables[table].filter((r) => db.canRead(table, r) && filters.every((f) => f(r)));
        if (op === 'update') {
          const targets = visible.filter((r) => table === 'notes' && db.ownsNotebook(r.notebook_id));
          if (typeof payload.slug === 'string') {
            for (const s of db.raceSlugs.splice(0)) {
              db.tables.notes.push({ id: `race-${s}`, notebook_id: targets[0]?.notebook_id, slug: s, status: 'draft', title: s, content: '' });
            }
            const clash = db.tables.notes.some(
              (n) => n.slug === payload.slug && targets.some((t) => t.notebook_id === n.notebook_id && t.id !== n.id)
            );
            if (clash) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
          }
          for (const r of targets) Object.assign(r, payload);
          const out = targets.map((r) => ({ ...r }));
          return { data: single ? out[0] ?? null : out, error: null };
        }
        if (orderBy) {
          const { col, asc } = orderBy;
          visible = [...visible].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (asc ? 1 : -1));
        }
        const out = visible.map((r) => {
          const copy: Row = { ...r };
          if (table === 'notes') {
            const nb = db.tables.notebooks.find((n) => n.id === r.notebook_id);
            copy.notebooks = nb && db.canRead('notebooks', nb) ? { slug: nb.slug, owner_id: nb.owner_id } : null;
          }
          return copy;
        });
        return { data: single ? out[0] ?? null : out, error: null };
      };

      const builder = {
        select: () => builder,
        update: (p: Row) => {
          op = 'update';
          payload = p;
          return builder;
        },
        eq: (c: string, v: unknown) => {
          filters.push((r) => r[c] === v);
          return builder;
        },
        in: (c: string, vs: unknown[]) => {
          filters.push((r) => vs.includes(r[c]));
          return builder;
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderBy = { col, asc: opts?.ascending !== false };
          return builder;
        },
        maybeSingle: () => {
          single = true;
          return builder;
        },
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve().then(run).then(resolve, reject),
      };
      return builder;
    };

    return {
      from: query,
      auth: { getUser: async () => ({ data: { user: db.userId ? { id: db.userId } : null }, error: null }) },
      storage: {
        from: () => ({
          createSignedUrl: async (path: string, ttl: number) => {
            db.signed.push(path);
            return { data: { signedUrl: `https://storage.test/sign/${path}?ttl=${ttl}&t=${db.signed.length}` }, error: null };
          },
        }),
      },
    } as unknown as SupabaseClient<Database>;
  }
}

const ALICE = '11111111-1111-4111-8111-111111111111';
const NB = '33333333-3333-4333-8333-333333333333';
const NB_EMPTY = '77777777-7777-4777-8777-777777777777';
const N_PUB_1 = '44444444-4444-4444-8444-444444444441';
const N_PUB_2 = '44444444-4444-4444-8444-444444444442';
const N_DRAFT = '44444444-4444-4444-8444-444444444443';
const IMG_PUB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const IMG_PUB_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const IMG_DRAFT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const IMG_REJECTED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';

function seed(): FakeDb {
  const db = new FakeDb();
  db.tables.profiles.push({ id: ALICE, username: 'alice' });
  db.tables.notebooks.push(
    { id: NB, owner_id: ALICE, slug: 'dbms-notes', title: 'DBMS Notes', description: null },
    { id: NB_EMPTY, owner_id: ALICE, slug: 'drafts-only', title: 'Drafts only', description: null }
  );
  db.tables.notes.push(
    {
      id: N_PUB_2, notebook_id: NB, slug: 'lecture-2', title: 'Lecture 2', content: 'Second **lecture**.',
      status: 'published', created_at: '2026-12-02T00:00:00Z', published_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-05T00:00:00Z',
    },
    {
      id: N_PUB_1, notebook_id: NB, slug: 'lecture-1', title: 'Lecture 1', content: '# Joins\n\nThe [?natural?] join.',
      status: 'published', created_at: '2026-12-01T00:00:00Z', published_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    },
    {
      id: N_DRAFT, notebook_id: NB, slug: null, title: 'Secret draft', content: 'DRAFT-ONLY-TEXT',
      status: 'draft', created_at: '2026-12-03T00:00:00Z', published_at: null, updated_at: '2026-12-06T00:00:00Z',
    },
    {
      id: '44444444-4444-4444-8444-444444444449', notebook_id: NB_EMPTY, slug: null, title: 'Only draft', content: 'x',
      status: 'draft', created_at: '2026-12-03T00:00:00Z', published_at: null, updated_at: '2026-12-03T00:00:00Z',
    }
  );
  db.tables.images.push(
    { id: IMG_PUB_B, note_id: N_PUB_1, storage_path: `${ALICE}/b.jpg`, order_index: 1, quality_status: 'passed' },
    { id: IMG_PUB, note_id: N_PUB_1, storage_path: `${ALICE}/a.jpg`, order_index: 0, quality_status: 'flagged' },
    { id: IMG_DRAFT, note_id: N_DRAFT, storage_path: `${ALICE}/secret.jpg`, order_index: 0, quality_status: 'passed' },
    { id: IMG_REJECTED, note_id: N_PUB_2, storage_path: `${ALICE}/blurry.jpg`, order_index: 0, quality_status: 'rejected' }
  );
  return db;
}

async function runTests() {
  // ---------------------------------------------------------------------------
  console.log('\n1. Note slugs');
  assert(slugifyTitle('Lecture 14: Electrophilic Aromatic Substitution & Arenium Ions') === 'lecture-14-electrophilic-aromatic-substitution-arenium-ions', 'Title becomes a readable slug');
  assert(slugifyTitle('Café — Résumé!') === 'cafe-resume', 'Accents are folded, punctuation dropped');
  assert(slugifyTitle('数学 ∫∑') === 'note', 'A title with no latin letters falls back to "note"');
  const long = slugifyTitle('a '.repeat(80) + 'end');
  assert(long.length <= 60 && !long.endsWith('-') && isValidNoteSlug(long), 'Long titles are cut to 60 chars without a trailing dash');
  assert(pickUniqueSlug('lecture-1', ['lecture-1', 'lecture-1-2']) === 'lecture-1-3', 'Collisions get -2, -3, …');
  assert(pickUniqueSlug('lecture-1', ['lecture-2']) === 'lecture-1', 'A free slug is used as is');
  assert(!isValidNoteSlug('../x') && !isValidNoteSlug('A-B') && !isValidNoteSlug(''), 'Malformed slugs are rejected');

  // ---------------------------------------------------------------------------
  console.log('\n2. Reserved paths and URL params');
  for (const name of ['dashboard', 'login', 'signup', 'api', 'settings', 'admin']) {
    assert(!isPublicUsername(name), `"/${name}/…" is never treated as a username`);
  }
  assert(isPublicUsername('alice') && !isPublicUsername('Alice') && !isPublicUsername('al'), 'Only valid lowercase usernames are looked up');
  assert(isPublicNotebookSlug('dbms-notes') && !isPublicNotebookSlug('x') && !isPublicNotebookSlug('Bad_Slug'), 'Notebook slugs follow the creation rules');
  assert(publicNotebookTag('alice', 'dbms-notes') === 'public-notebook:alice/dbms-notes', 'Cache tag per notebook');

  // ---------------------------------------------------------------------------
  console.log('\n3. Public read model (signed-out RLS)');
  const db = seed();
  const anon = db.client();
  const data = await fetchPublicNotebook(anon, 'alice', 'dbms-notes');
  assert(data !== null && data.notes.length === 2, 'Only the 2 published notes are returned');
  assert(!JSON.stringify(data).includes('DRAFT-ONLY-TEXT') && !JSON.stringify(data).includes('Secret draft'), 'Draft title and text never appear');
  assert(data?.notes[0].id === N_PUB_1 && data?.notes[1].id === N_PUB_2, 'Notes are in course order (oldest first)');
  assert(data?.notes[0].content === '# Joins\n\nThe natural join.', 'Any leftover flag marker is stripped');
  assert(
    JSON.stringify(data?.notes[0].images) === JSON.stringify([{ id: IMG_PUB }, { id: IMG_PUB_B }]),
    'Photos of a published note, in page order'
  );
  assert(data?.notes[1].images.length === 0, 'Rejected photos are left out');
  assert(!JSON.stringify(data).includes('storage') && !JSON.stringify(data).includes('.jpg'), 'No storage paths or URLs in the cached data');
  assert(data?.lastUpdated === '2026-12-05T00:00:00Z', 'Last updated is the latest publish or edit of a published note');
  assert(findNoteBySlug(data!, 'lecture-2')?.index === 1 && findNoteBySlug(data!, N_PUB_1)?.index === 0, 'Notes are found by slug (or id)');
  assert(findNoteBySlug(data!, 'secret-draft') === null, 'A draft has no public note page');
  assert((await fetchPublicNotebook(anon, 'alice', 'drafts-only')) === null, 'A notebook with only drafts is a 404');
  assert((await fetchPublicNotebook(anon, 'alice', 'missing')) === null, 'A missing notebook is a 404');
  assert((await fetchPublicNotebook(anon, 'nobody', 'dbms-notes')) === null, 'A missing user is a 404');
  assert((await fetchPublicNotebook(anon, 'dashboard', 'dbms-notes')) === null, 'A reserved path is a 404');

  // Even with the owner's session, drafts stay out (explicit status filter).
  db.userId = ALICE;
  const asOwner = await fetchPublicNotebook(db.client(), 'alice', 'dbms-notes');
  assert(asOwner?.notes.length === 2 && (await fetchPublicNotebook(db.client(), 'alice', 'drafts-only')) === null, "The owner's session can't leak drafts either");
  db.userId = null;

  // ---------------------------------------------------------------------------
  console.log('\n4. /api/img authorization');
  const admin = db.client();
  const url1 = await resolvePublicImage(anon, admin, IMG_PUB);
  assert(url1 !== null && url1.includes(`${ALICE}/a.jpg`) && url1.includes(`ttl=${IMAGE_SIGNED_URL_TTL_SECONDS}`), 'Photo of a published note gets a signed URL');
  const url2 = await resolvePublicImage(anon, admin, IMG_PUB);
  assert(url2 !== null && url2 !== url1, 'Every request signs a fresh URL (nothing baked in)');
  const before = db.signed.length;
  assert((await resolvePublicImage(anon, admin, IMG_DRAFT)) === null, 'Photo of a draft note is a 404');
  assert((await resolvePublicImage(anon, admin, IMG_REJECTED)) === null, 'Rejected photo is a 404');
  assert((await resolvePublicImage(anon, admin, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9')) === null, 'Unknown id is a 404');
  assert((await resolvePublicImage(anon, admin, '../../etc/passwd')) === null && !isImageId('not-a-uuid'), 'Non-UUID ids are rejected');
  assert(db.signed.length === before, 'Nothing is signed unless the photo is public');
  assert(IMAGE_REDIRECT_MAX_AGE_SECONDS < IMAGE_SIGNED_URL_TTL_SECONDS, 'Browsers reuse the redirect for less time than the URL lives');

  // Unpublishing makes the photo unavailable at once.
  db.tables.notes.find((n) => n.id === N_PUB_1)!.status = 'draft';
  assert((await resolvePublicImage(anon, admin, IMG_PUB)) === null, 'After unpublish the photo is a 404');
  db.tables.notes.find((n) => n.id === N_PUB_1)!.status = 'published';

  // ---------------------------------------------------------------------------
  console.log('\n5. Publish assigns a stable slug');
  const pdb = seed();
  pdb.userId = ALICE;
  const owner = pdb.client();
  const draft = pdb.tables.notes.find((n) => n.id === N_DRAFT)!;
  draft.title = 'Lecture 1';
  const pub = await publishNote(owner, { noteId: N_DRAFT, title: 'Lecture 1', content: 'Hello', confirmUnresolved: false });
  assert(pub.ok && draft.slug === 'lecture-1-2', 'First publish picks a free slug (lecture-1 is taken → lecture-1-2)');
  assert(pub.ok && pub.paths.notePublicPath === '/alice/dbms-notes/lecture-1-2' && pub.note.slug === 'lecture-1-2', 'Publish returns the note page path to revalidate');
  await saveNote(owner, { noteId: N_DRAFT, title: 'Renamed lecture', content: 'Hello' });
  assert(draft.slug === 'lecture-1-2', 'Renaming a published note keeps its link');
  const un = await unpublishNote(owner, { noteId: N_DRAFT });
  assert(un.ok && draft.slug === 'lecture-1-2' && un.paths.notePublicPath === '/alice/dbms-notes/lecture-1-2', 'Unpublish keeps the slug and returns its path to revalidate');
  const re = await publishNote(owner, { noteId: N_DRAFT, title: 'Totally new title', content: 'Hello', confirmUnresolved: false });
  assert(re.ok && draft.slug === 'lecture-1-2', 'Republishing reuses the same link');

  const rdb = seed();
  rdb.userId = ALICE;
  rdb.raceSlugs = ['secret-draft'];
  const raced = await publishNote(rdb.client(), { noteId: N_DRAFT, title: 'Secret draft', content: 'x', confirmUnresolved: false });
  assert(raced.ok && rdb.tables.notes.find((n) => n.id === N_DRAFT)!.slug === 'secret-draft-2', 'A slug taken at the same moment is retried with the next one');

  // ---------------------------------------------------------------------------
  console.log('\n6. noindex and link previews');
  assert(PUBLIC_PAGES_NOINDEX === true, 'Public pages are noindex by default');
  const robots = publicRobots as { index: boolean; follow: boolean };
  assert(robots.index === false && robots.follow === false, 'Robots meta is noindex, nofollow');
  const meta = publicMetadata({ title: 'T', description: 'D', path: '/alice/dbms-notes', type: 'website', author: 'alice' });
  const og = meta.openGraph as { title?: string; description?: string; url?: string };
  const noteMeta = publicMetadata({ title: 'N', description: 'D', path: '/alice/dbms-notes/l1', type: 'article', author: 'alice', imagePath: '/alice/dbms-notes/opengraph-image' });
  const noteOg = noteMeta.openGraph as { images?: { url: string }[] };
  assert(noteOg.images?.[0]?.url === '/alice/dbms-notes/opengraph-image', 'Note pages keep the notebook preview image');
  assert(og.title === 'T' && og.description === 'D' && og.url === '/alice/dbms-notes', 'Open Graph title, description and URL are set');
  assert(excerpt('# Heading\n\nSome **bold** text with $x^2$ and a [link](https://x.y).\n\n```\ncode\n```') === 'Heading Some bold text with $x^2$ and a link.', 'Preview text drops markdown syntax and code');
  assert(excerpt('word '.repeat(100), 50).length <= 50 && excerpt('word '.repeat(100), 50).endsWith('…'), 'Long previews are cut at a word with an ellipsis');
  assert(withoutRepeatedTitle('# Lecture Notes — Dec 7\n\n## Parsers\nText', 'Lecture Notes - Dec 7') === '## Parsers\nText', 'A first heading repeating the title is not shown twice');
  assert(
    withoutRepeatedTitle('# Dec 7\n\nPage one.\n\n# Dec 7\n\nPage two.\n\n```\n# Dec 7\n```', 'Dec 7') === 'Page one.\n\nPage two.\n\n```\n# Dec 7\n```',
    'Title headings repeated on every photographed page are dropped, but not inside code'
  );
  assert(withoutRepeatedTitle('# Joins\n\nText', 'Lecture 1') === '# Joins\n\nText', 'A different first heading is kept');
  assert(readMinutes('word '.repeat(450)) === 2 && readMinutes('') === 1, 'Read time rounds to whole minutes (at least 1)');

  // ---------------------------------------------------------------------------
  console.log('\n7. Read-only renderer');
  const html = renderToStaticMarkup(
    createElement(NoteMarkdown, {
      content: '# Joins\n\n## Inner\n\nPrice $5 and $$a^2+b^2$$ and <script>alert(1)</script> [x](javascript:alert(1))',
      headingShift: 2,
    })
  );
  assert(html.includes('<h3>Joins</h3>') && html.includes('<h4>Inner</h4>'), 'Note headings nest under the page title (no extra h1)');
  assert(!html.includes('<script') && !html.includes('javascript:'), 'Raw HTML and javascript: links are removed');
  assert(html.includes('class="katex') && html.includes('$5'), 'Math renders; a price stays text');
  assert(!html.includes('<button'), 'No interactive flag buttons on public pages');
  const links = renderToStaticMarkup(createElement(NoteMarkdown, { content: '[site](https://example.com) ![diagram](https://evil.test/x.png)' }));
  assert(links.includes('target="_blank"') && links.includes('rel="noopener noreferrer nofollow ugc"'), 'Links open in a new tab without referrer');
  assert(!links.includes('<img') && !links.includes('evil.test') && links.includes('[image: diagram]'), 'Remote images are never loaded; alt text is shown');
  const mathNote = String.raw`Cost \(O(n)\), \[x^2\], $$\begin{aligned}a&=b\\c&=d\end{aligned}$$ and $y$ but $5 and $10.` + '\n\n| a | b |\n|---|---|\n| 1 | 2 |';
  const pubHtml = renderToStaticMarkup(createElement(NoteMarkdown, { content: mathNote }));
  const reviewHtml = renderToStaticMarkup(createElement(FlaggedMarkdown, { content: mathNote }));
  const count = (h: string, re: RegExp) => (h.match(re) ?? []).length;
  assert(
    count(pubHtml, /class="katex"/g) === count(reviewHtml, /class="katex"/g) && count(pubHtml, /class="katex"/g) === 4 && !pubHtml.includes('katex-error'),
    'Public pages render the same formulas as the review page'
  );
  assert(pubHtml.includes('<table>') && pubHtml.includes('$5 and $10'), 'Tables and prices render like on the review page');

  console.log(`\nPublic Test Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
