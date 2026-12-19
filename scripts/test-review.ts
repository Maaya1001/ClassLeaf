/**
 * Phase 4 review & publish tests: marker helpers, safe markdown rendering,
 * and owner-only note mutations (save / publish / unpublish / delete).
 *
 * Run: npx tsx scripts/test-review.ts
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../src/lib/supabase/types';
import {
  findMarkers,
  keepMarker,
  replaceMarker,
  stripAllMarkers,
  flagsFromMarkers,
  formatFlagCounter,
  sanitizeReplacement,
  repairMarkers,
} from '../src/lib/review/markers';
import { prepareMath } from '../src/lib/review/math';
import { FlaggedMarkdown } from '../src/components/review/FlaggedMarkdown';
import {
  saveNote,
  publishNote,
  unpublishNote,
  deleteNote,
  NOT_FOUND_MESSAGE,
} from '../src/lib/review/noteMutations';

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
// Mock Supabase client that applies the same RLS rules as the real policies:
//   notes: owner full access; anyone may SELECT published notes
//   notebooks: owner full access; anyone may SELECT if it has a published note
// =============================================================================
type Row = Record<string, unknown>;

class FakeSupabase {
  userId: string | null = null;
  removedPaths: string[] = [];
  tables: Record<string, Row[]> = { profiles: [], notebooks: [], notes: [], images: [], note_figures: [] };

  private ownsNotebook(notebookId: unknown) {
    return this.tables.notebooks.some((nb) => nb.id === notebookId && nb.owner_id === this.userId);
  }

  private canRead(table: string, row: Row): boolean {
    if (table === 'notes') return row.status === 'published' || this.ownsNotebook(row.notebook_id);
    if (table === 'notebooks') {
      return (
        row.owner_id === this.userId ||
        this.tables.notes.some((n) => n.notebook_id === row.id && n.status === 'published')
      );
    }
    if (table === 'images' || table === 'note_figures') {
      const note = this.tables.notes.find((n) => n.id === row.note_id);
      return Boolean(note && (note.status === 'published' || this.ownsNotebook(note.notebook_id)));
    }
    return true;
  }

  private canWrite(table: string, row: Row): boolean {
    if (table === 'notes') return this.ownsNotebook(row.notebook_id);
    return false;
  }

  client(): SupabaseClient<Database> {
    const db = this as FakeSupabase;
    const query = (table: string) => {
      let op: 'select' | 'update' | 'delete' = 'select';
      let payload: Row = {};
      const filters: [string, unknown][] = [];
      let single = false;

      const run = () => {
        const visible = db.tables[table].filter((r) => db.canRead(table, r) && filters.every(([c, v]) => r[c] === v));
        if (op === 'update') {
          const targets = visible.filter((r) => db.canWrite(table, r));
          for (const r of targets) Object.assign(r, payload);
          const out = targets.map((r) => ({ ...r }));
          return { data: single ? out[0] ?? null : out, error: null };
        }
        if (op === 'delete') {
          const targets = new Set(visible.filter((r) => db.canWrite(table, r)));
          db.tables[table] = db.tables[table].filter((r) => !targets.has(r));
          if (table === 'notes') {
            db.tables.images = db.tables.images.filter((img) => ![...targets].some((n) => n.id === img.note_id));
            db.tables.note_figures = db.tables.note_figures.filter((f) => ![...targets].some((n) => n.id === f.note_id));
          }
          return { data: null, error: null };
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
        delete: () => {
          op = 'delete';
          return builder;
        },
        eq: (c: string, v: unknown) => {
          filters.push([c, v]);
          return builder;
        },
        order: () => builder,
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
          remove: async (paths: string[]) => {
            db.removedPaths.push(...paths);
            return { data: [], error: null };
          },
        }),
      },
    } as unknown as SupabaseClient<Database>;
  }
}

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const NB_ALICE = '33333333-3333-4333-8333-333333333333';
const NOTE_DRAFT = '44444444-4444-4444-8444-444444444444';
const NOTE_PUBLISHED = '55555555-5555-4555-8555-555555555555';
const MISSING_NOTE = '66666666-6666-4666-8666-666666666666';

function seed(): FakeSupabase {
  const db = new FakeSupabase();
  db.tables.profiles.push({ id: ALICE, username: 'alice' }, { id: BOB, username: 'bob' });
  db.tables.notebooks.push({ id: NB_ALICE, owner_id: ALICE, slug: 'dbms-notes' });
  db.tables.notes.push(
    {
      id: NOTE_DRAFT,
      notebook_id: NB_ALICE,
      title: 'Lecture 1',
      content: 'The [?bromonium?] ion and [?FeBr4?].',
      flags: [{ word: 'bromonium' }, { word: 'FeBr4' }],
      status: 'draft',
      published_at: null,
    },
    {
      id: NOTE_PUBLISHED,
      notebook_id: NB_ALICE,
      title: 'Lecture 0',
      content: 'Already public.',
      flags: [],
      status: 'published',
      published_at: '2026-12-01T00:00:00.000Z',
    }
  );
  db.tables.images.push(
    { id: 'img-1', note_id: NOTE_DRAFT, storage_path: `${ALICE}/a.jpg` },
    { id: 'img-2', note_id: NOTE_DRAFT, storage_path: `${ALICE}/b.jpg` }
  );
  return db;
}

const noteRow = (db: FakeSupabase, id: string) => db.tables.notes.find((n) => n.id === id);

async function runTests() {
  // ---------------------------------------------------------------------------
  console.log('\n1. Marker helpers');
  const sample = 'A [?x?] and [?x?] then `[?code?]`.\n\n```\n[?fenced?]\n```\n[?y z?]';
  const found = findMarkers(sample);
  assert(found.length === 3, 'Finds markers outside code only (3)');
  assert(found[0].word === 'x' && found[1].word === 'x' && found[1].offset !== found[0].offset, 'Duplicate words get distinct offsets');
  assert(keepMarker(sample, found[1].offset) === sample.replace('and [?x?]', 'and x'), 'Keep touches only the tapped marker');
  assert(replaceMarker(sample, found[2].offset, ' yes ') === sample.replace('[?y z?]', 'yes'), 'Edit replaces the marker with the trimmed correction');
  assert(replaceMarker(sample, found[0].offset, '   ') === null, 'Blank correction is rejected');
  assert(keepMarker(sample, found[0].offset + 1) === null, 'Stale offset does nothing');
  assert(sanitizeReplacement('a\nb [?c?]') === 'a b c', 'Correction cannot add line breaks or new markers');
  const stripped = stripAllMarkers(sample);
  assert(!/\[\?(x|y z)\?\]/.test(stripped) && stripped.includes('`[?code?]`') && stripped.includes('[?fenced?]'), 'Strip converts markers to text but leaves code untouched');
  const flags = flagsFromMarkers('line\n[?a?] b');
  assert(flags.length === 1 && flags[0].position.charIndex === 5 && flags[0].position.lineIndex === 1, 'Flags rebuilt with offset and line');
  assert(formatFlagCounter(4) === '4 words to check' && formatFlagCounter(1) === '1 word to check' && formatFlagCounter(0) === 'All words checked', 'Counter copy');

  // ---------------------------------------------------------------------------
  console.log('\n2. Safe markdown rendering');
  const md =
    '# Title\n\nThe [?bromonium?] ion in `[?code?]`.\n\n<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n[click](javascript:alert(1)) <b onclick="x()">bold</b>';
  const html = renderToStaticMarkup(createElement(FlaggedMarkdown, { content: md, onFlagClick: () => {} }));
  assert(/<button[^>]*data-flag-offset="\d+"[^>]*>bromonium<\/button>/.test(html), 'Flagged word renders as a clickable highlight with its offset');
  assert(html.includes('<code>[?code?]</code>'), 'Markers inside code stay literal');
  assert(!/<script/i.test(html) && !html.includes('alert(1)</script>'), 'No <script> from note content');
  assert(!/onerror|onclick/i.test(html), 'No inline event handlers');
  assert(!/javascript:/i.test(html), 'No javascript: links');
  assert(!/<img/i.test(html) && !/<b[\s>]/i.test(html), 'Raw HTML tags are not rendered');
  const readOnly = renderToStaticMarkup(createElement(FlaggedMarkdown, { content: 'a [?b?] c' }));
  assert(readOnly.includes('<mark') && !readOnly.includes('<button'), 'Read-only mode renders plain highlights');

  // ---------------------------------------------------------------------------
  console.log('\n3. Save draft (owner only)');
  {
    const db = seed();
    db.userId = ALICE;
    const res = await saveNote(db.client(), { noteId: NOTE_DRAFT, title: '  Lecture 1 (fixed) ', content: 'The bromonium ion and [?FeBr4?].' });
    const row = noteRow(db, NOTE_DRAFT)!;
    assert(res.ok && row.title === 'Lecture 1 (fixed)', 'Owner can save; title trimmed');
    assert(res.ok && res.note.flagCount === 1 && (row.flags as unknown[]).length === 1, 'Flags recomputed from remaining markers');
    assert(res.ok && res.paths.publicPath === '/alice/dbms-notes' && res.paths.notebookPath === '/dashboard/dbms-notes', 'Returns paths to revalidate');

    const bad = await saveNote(db.client(), { noteId: NOTE_DRAFT, title: '   ', content: 'x' });
    assert(!bad.ok && bad.code === 'invalid', 'Blank title rejected');
    const tooLong = await saveNote(db.client(), { noteId: NOTE_DRAFT, title: 'ok', content: 'x'.repeat(100_001) });
    assert(!tooLong.ok && tooLong.code === 'invalid', 'Oversized content rejected');
    const notUuid = await saveNote(db.client(), { noteId: '../etc', title: 'ok', content: 'x' });
    assert(!notUuid.ok && notUuid.code === 'invalid', 'Non-UUID note id rejected');

    const published = await saveNote(db.client(), { noteId: NOTE_PUBLISHED, title: 'Lecture 0', content: 'Now with [?typo?].' });
    assert(published.ok && noteRow(db, NOTE_PUBLISHED)!.content === 'Now with typo.', 'Saving a published note never stores markers');
  }

  // ---------------------------------------------------------------------------
  console.log('\n4. Other users cannot modify notes');
  {
    const db = seed();
    const before = JSON.stringify(db.tables.notes);
    db.userId = BOB;
    const draftSave = await saveNote(db.client(), { noteId: NOTE_DRAFT, title: 'pwned', content: 'pwned' });
    assert(!draftSave.ok && draftSave.code === 'not_found' && draftSave.error === NOT_FOUND_MESSAGE, "Bob can't save Alice's draft (not found)");
    const pubSave = await saveNote(db.client(), { noteId: NOTE_PUBLISHED, title: 'pwned', content: 'pwned' });
    assert(!pubSave.ok && pubSave.code === 'not_found', "Bob can't edit Alice's published note even though he can read it");
    const pub = await publishNote(db.client(), { noteId: NOTE_DRAFT, title: 'x', content: 'x', confirmUnresolved: true });
    assert(!pub.ok && pub.code === 'not_found', "Bob can't publish Alice's draft");
    const unpub = await unpublishNote(db.client(), { noteId: NOTE_PUBLISHED });
    assert(!unpub.ok && unpub.code === 'not_found', "Bob can't unpublish Alice's note");
    const del = await deleteNote(db.client(), { noteId: NOTE_PUBLISHED });
    assert(!del.ok && del.code === 'not_found', "Bob can't delete Alice's note");
    const missing = await saveNote(db.client(), { noteId: MISSING_NOTE, title: 'x', content: 'x' });
    assert(!missing.ok && missing.error === NOT_FOUND_MESSAGE, 'Missing and foreign notes give the same answer');
    assert(JSON.stringify(db.tables.notes) === before && db.removedPaths.length === 0, 'Nothing changed in the database or storage');

    db.userId = null;
    const anon = await publishNote(db.client(), { noteId: NOTE_DRAFT, title: 'x', content: 'x', confirmUnresolved: true });
    assert(!anon.ok && anon.code === 'unauthenticated', 'Signed-out requests are rejected');
  }

  // ---------------------------------------------------------------------------
  console.log('\n5. Publish');
  {
    const db = seed();
    db.userId = ALICE;
    const content = 'The [?bromonium?] ion and [?FeBr4?].';
    const blocked = await publishNote(db.client(), { noteId: NOTE_DRAFT, title: 'Lecture 1', content });
    assert(!blocked.ok && blocked.code === 'needs_confirmation' && blocked.unresolved.join(',') === 'bromonium,FeBr4', 'Unresolved flags need explicit confirmation (lists them)');
    assert(noteRow(db, NOTE_DRAFT)!.status === 'draft', 'Still a draft until confirmed');

    const fixedNow = new Date('2026-12-04T10:00:00.000Z');
    const ok = await publishNote(db.client(), { noteId: NOTE_DRAFT, title: 'Lecture 1', content, confirmUnresolved: true }, () => fixedNow);
    const row = noteRow(db, NOTE_DRAFT)!;
    assert(ok.ok && row.status === 'published' && row.published_at === fixedNow.toISOString(), 'Sets status and published_at');
    assert(row.content === 'The bromonium ion and FeBr4.' && (row.flags as unknown[]).length === 0, 'Remaining markers become plain text; flags cleared');

    const db2 = seed();
    db2.userId = ALICE;
    const clean = await publishNote(db2.client(), { noteId: NOTE_DRAFT, title: 'Lecture 1', content: 'All checked.' });
    assert(clean.ok && noteRow(db2, NOTE_DRAFT)!.status === 'published', 'No flags: publishes without confirmation');
  }

  // ---------------------------------------------------------------------------
  console.log('\n6. Unpublish and delete');
  {
    const db = seed();
    db.userId = ALICE;
    const un = await unpublishNote(db.client(), { noteId: NOTE_PUBLISHED });
    const row = noteRow(db, NOTE_PUBLISHED)!;
    assert(un.ok && row.status === 'draft' && row.published_at === null, 'Unpublish returns the note to draft');
    assert(un.ok && un.paths.publicPath === '/alice/dbms-notes', 'Unpublish returns the public path to revalidate');

    db.tables.note_figures.push({ id: 'fig-1', note_id: NOTE_DRAFT, storage_path: `${ALICE}/figures/f.jpg` });
    const del = await deleteNote(db.client(), { noteId: NOTE_DRAFT });
    assert(del.ok && !noteRow(db, NOTE_DRAFT), 'Owner can delete a note');
    assert(db.removedPaths.join(',') === `${ALICE}/a.jpg,${ALICE}/b.jpg,${ALICE}/figures/f.jpg`, "The note's photos and diagram crops are removed from storage");
    assert(!db.tables.note_figures.some((f) => f.note_id === NOTE_DRAFT), 'Figure rows go with the note');
    assert(!db.tables.images.some((i) => i.note_id === NOTE_DRAFT), 'Image rows go with the note');

    const delPublished = await deleteNote(db.client(), { noteId: NOTE_PUBLISHED });
    assert(delPublished.ok && db.tables.notes.length === 0, 'Published notes can be deleted too');
  }

  // ---------------------------------------------------------------------------
  console.log('\n7. Math (KaTeX)');
  {
    // Patterns the pipeline actually writes, joined with real newlines.
    const math = [
      String.raw`- \(S \rightarrow aSb \mid E\)`,
      String.raw`- \(\text{Input} \rightarrow i + i \$\)`,
      String.raw`- then $\text{Follow}(S) = \{ \$ \}$`,
      String.raw`- where $a$ is $[?CULT?]$ and [?word?] here`,
      '',
      String.raw`$$\text{Follow}(A) = \{ \$ \}$$`,
      '',
      String.raw`\[`,
      String.raw`E \rightarrow [?iE?]'`,
      String.raw`\]`,
      '',
      '`' + String.raw`\(code\)` + '`' + String.raw` and $5 apples cost $10, or \$3.`,
      '',
      String.raw`$\href{javascript:alert(1)}{x}$ $\url{javascript:alert(2)}$`,
    ].join('\n');

    const html = renderToStaticMarkup(createElement(FlaggedMarkdown, { content: math, onFlagClick: () => {} }));
    const tex = [...html.matchAll(/<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>/g)].map((m) => m[1]);
    const withoutTex = html.replace(/<annotation[\s\S]*?<\/annotation>/g, '');

    assert(tex.length === 9 && !html.includes('katex-error'), 'All four delimiter styles render as formulas, no KaTeX errors');
    assert(tex.some((t) => t.includes(String.raw`\text{Follow}(S) = \{ {\char36} \}`)), String.raw`"\$" inside a formula no longer ends it early`);
    assert(html.includes('and $5 apples cost $10, or $3.'), 'Prices stay as text');
    assert(html.includes(String.raw`<code>\(code\)</code>`), 'Math delimiters inside code stay literal');

    const markers = findMarkers(math);
    const buttons = [...html.matchAll(/data-flag-offset="(-?\d+)"[^>]*aria-label="Check flagged word: ([^"]*)"/g)].map((m) => [Number(m[1]), m[2]]);
    assert(
      JSON.stringify(buttons) === JSON.stringify(markers.map((m) => [m.offset, m.word])),
      'Every flag (in text, inline formula, display formula) is clickable at its stored offset'
    );
    assert(!tex.some((t) => t.includes('[?')), 'Formulas are drawn without [? ?] brackets');
    assert(/data-flag-offset="\d+"[^>]*class="[^"]*block w-full/.test(html), 'A flagged display formula is highlighted as a block');
    assert(!/href="javascript|javascript:alert/i.test(withoutTex), String.raw`\href / \url in formulas never produce links`);

    const prepared = prepareMath(math);
    const iE = markers.find((m) => m.word === 'iE')!;
    const preparedIndex = prepared.text.indexOf('[?iE?]');
    assert(prepared.toOriginal(preparedIndex) === iE.offset, 'Prepared-text offsets map back to the stored markdown');
    assert(prepareMath('no math here').text === 'no math here', 'Text without math is untouched');

    // From a real draft: "$$" at line start with the formula on the same line used
    // to open a block that never closed and swallowed the rest of the note.
    const aligned = [
      '### Example:',
      '',
      String.raw`$$\begin{aligned}`,
      String.raw`A &\to ABC \\`,
      String.raw`C &\to c`,
      String.raw`\end{aligned}$$`,
      '',
      String.raw`- $\text{Follow}(A) = \{\$\}$`,
      String.raw`- $\text{Follow}(B) = \{[?c?]\}$`,
      '1. Rule:',
      String.raw`   $$\text{First}(A) = \{[?a?]\}$$`,
      '2. Next',
    ].join('\n');
    const alignedHtml = renderToStaticMarkup(createElement(FlaggedMarkdown, { content: aligned, onFlagClick: () => {} }));
    const alignedTex = [...alignedHtml.matchAll(/<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>/g)].map((m) => m[1]);
    assert(!alignedHtml.includes('katex-error') && alignedTex.length === 4, 'A "$$\\begin{aligned}…$$" block renders and the formulas after it still render');
    assert((alignedHtml.match(/class="katex-display"/g) ?? []).length === 2, 'Display formulas render in display mode (also inside a list item)');
    const alignedButtons = [...alignedHtml.matchAll(/data-flag-offset="(\d+)"/g)].map((m) => Number(m[1]));
    assert(
      JSON.stringify(alignedButtons) === JSON.stringify(findMarkers(aligned).map((m) => m.offset)),
      'Flags after a display block stay clickable at their stored offsets'
    );
    assert(/<ol>[\s\S]*katex-display[\s\S]*<\/ol>/.test(alignedHtml) && alignedHtml.includes('Next'), 'A formula inside a numbered list keeps the list together');
  }

  // ---------------------------------------------------------------------------
  console.log('\n8. Broken flags are caught');
  {
    const broken = String.raw`$\text{First}(A) = \text{First}(B) [?U? \text{First}(C)]$`;
    const fixed = repairMarkers(broken);
    assert(
      fixed.repaired === 1 && fixed.content === String.raw`$\text{First}(A) = \text{First}(B) [?U?] \text{First}(C)$`,
      '"[?U? rest]" becomes a proper flag and its stray "]" is dropped'
    );
    const variants = repairMarkers('A [?ATP? ] B [ ?NADPH?] C [?Krebs] D [?] E [?word? end');
    assert(
      variants.repaired === 5 && findMarkers(variants.content).map((m) => m.word).join('|') === 'ATP|NADPH|Krebs|unclear|word',
      'Spaced, half-closed, empty and unclosed markers all become flags'
    );
    const untouched = 'Fine [?ok?], a [link](https://x.y), `[?code? x]`, \\[ x \\] and a[i]';
    assert(repairMarkers(untouched).repaired === 0 && repairMarkers(untouched).content === untouched, 'Correct markers, links, code and math brackets are left alone');

    // The review page shows it as a clickable flag on the formula.
    const html = renderToStaticMarkup(createElement(FlaggedMarkdown, { content: fixed.content, onFlagClick: () => {} }));
    assert(html.includes('<button') && !html.includes('[?U?') && !html.includes('katex-error'), 'The repaired flag is clickable on the review page');

    // Saving a draft stores the repaired form; publishing counts and strips it.
    const db = seed();
    db.userId = ALICE;
    const client = db.client();
    await saveNote(client, { noteId: NOTE_DRAFT, title: 'Lecture 1', content: broken });
    assert(noteRow(db, NOTE_DRAFT)?.content === fixed.content, 'Saving a draft stores the repaired flag');
    const ask = await publishNote(client, { noteId: NOTE_DRAFT, title: 'Lecture 1', content: broken, confirmUnresolved: false });
    assert(!ask.ok && ask.code === 'needs_confirmation' && ask.unresolved.join() === 'U', 'Publishing asks about the broken flag like any other unchecked word');
    const pub = await publishNote(client, { noteId: NOTE_DRAFT, title: 'Lecture 1', content: broken, confirmUnresolved: true });
    assert(pub.ok && !String(noteRow(db, NOTE_DRAFT)?.content).includes('[?'), 'A published note never contains a broken flag');
  }

  console.log(`\nReview Test Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
