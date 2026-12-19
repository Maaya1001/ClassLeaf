/**
 * Phase 7 diagram figure tests: markdown linking, box checks, cropping,
 * storage, access rules of /api/figure, safe rendering, and scoring/verify
 * ignoring figures. No Gemini calls, no real database.
 *
 * Run: npx tsx scripts/test-figures.ts
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import sharp from 'sharp';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../src/lib/supabase/types';
import {
  figureCaption,
  figureIdFromSrc,
  figureIdsIn,
  figureMarkdown,
  linkFigureMarkers,
  removeFigure,
  stripFigures,
} from '../src/lib/figures/markdown';
import { boxToPixels, cropFigure, normalizeBox, normalizeRotation } from '../src/lib/figures/crop';
import { storePageFigures } from '../src/lib/figures/store';
import { resolveFigure } from '../src/lib/figures/resolve';
import { combinedPageResponseSchema, rotationForTextUp, usableFigures } from '../src/lib/pipeline/combined';
import { rotateFigure } from '../src/lib/figures/rotate';
import { verifyAndFlag } from '../src/lib/pipeline/verify';
import { renderNoteHtml } from '../src/lib/public/renderNote';
import { excerpt } from '../src/lib/public/notebook';
import { FlaggedMarkdown } from '../src/components/review/FlaggedMarkdown';
import { tokenizeForScoring } from './eval-text';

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

const ID1 = '0b0a8a3e-6f1c-4d2a-9b3e-2f4c5d6e7f80';
const ID2 = '1c1b9b4f-7a2d-4e3b-8c4f-3a5d6e7f8091';

/** Tiny Supabase stand-in: tables of rows, eq filters, storage that records calls. */
function mockClient(tables: Record<string, Record<string, unknown>[]>, opts: { failUpload?: string } = {}) {
  const log = { uploads: [] as string[], removed: [] as string[], inserted: [] as Record<string, unknown>[], signed: [] as string[] };
  const query = (table: string) => {
    const filters: [string, unknown][] = [];
    let op: 'select' | 'delete' = 'select';
    const rows = () => (tables[table] ?? []).filter((r) => filters.every(([c, v]) => r[c] === v));
    const q = {
      select: () => q,
      delete: () => {
        op = 'delete';
        return q;
      },
      eq: (c: string, v: unknown) => {
        filters.push([c, v]);
        return q;
      },
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      insert: async (row: Record<string, unknown>) => {
        log.inserted.push(row);
        (tables[table] ??= []).push(row);
        return { error: null };
      },
      then: (resolve: (v: unknown) => void) => {
        if (op === 'delete') {
          const keep = (tables[table] ?? []).filter((r) => !filters.every(([c, v]) => r[c] === v));
          tables[table] = keep;
          return resolve({ data: null, error: null });
        }
        return resolve({ data: rows(), error: null });
      },
    };
    return q;
  };
  const client = {
    from: query,
    storage: {
      from: () => ({
        upload: async (path: string) => {
          if (opts.failUpload && path.includes(opts.failUpload)) return { error: { message: 'boom' } };
          log.uploads.push(path);
          return { data: { path }, error: null };
        },
        remove: async (paths: string[]) => {
          log.removed.push(...paths);
          return { error: null };
        },
        createSignedUrl: async (path: string) => {
          log.signed.push(path);
          return { data: { signedUrl: `https://storage.test/${path}?sig` }, error: null };
        },
      }),
    },
  };
  return { client: client as unknown as SupabaseClient<Database>, log, tables };
}

async function run() {
  console.log('Figure markdown');
  {
    const md = 'Kruskal Algo.\n[[figure:1]]\nMin Cost = 21\n[[figure: 2]]\n[[figure:3]]';
    const out = linkFigureMarkers(md, [
      { index: 1, id: ID1, caption: 'Graph A to G' },
      { index: 2, id: ID2, caption: 'Tree' },
    ]);
    assert(out.includes(`![Graph A to G](/api/figure/${ID1})`) && out.includes(`![Tree](/api/figure/${ID2})`), 'Markers become figure image lines');
    assert(!out.includes('[[figure'), 'A marker with no saved figure is removed');
    assert(out.indexOf('Kruskal') < out.indexOf(ID1) && out.indexOf(ID1) < out.indexOf('Min Cost'), 'Figures stay where the AI marked them');
    const appended = linkFigureMarkers('Only text', [{ index: 1, id: ID1, caption: 'Graph' }]);
    assert(appended.endsWith(`![Graph](/api/figure/${ID1})`), 'A figure the AI never placed goes at the end of the page');
    assert(linkFigureMarkers('a [[figure:1]] b [[figure:1]]', [{ index: 1, id: ID1, caption: 'G' }]).split(ID1).length === 2, 'A figure is placed once even if marked twice');
    assert(figureIdsIn(out).join() === [ID1, ID2].join(), 'Lists the figures a note links, in order');
    const removed = removeFigure(out, ID1);
    assert(!removed.includes(ID1) && removed.includes(ID2) && removed.includes('Min Cost'), 'Remove figure deletes only that figure line');
    assert(stripFigures(out).includes('Min Cost') && !stripFigures(out).includes('Graph'), 'Stripping figures keeps the text');
  }
  {
    const nasty = figureMarkdown(ID1, 'x](javascript:alert(1)) <img src=x onerror=alert(1)> [y]');
    assert(nasty.startsWith('![') && nasty.endsWith(`](/api/figure/${ID1})`) && !/[<>]|\]\(javascript/.test(nasty.slice(2, -50)), 'Captions cannot break out of the image syntax');
    assert(figureCaption('   ') === 'Diagram' && figureCaption('a'.repeat(400)).length <= 160, 'Empty captions get a default; long ones are shortened');
    assert(figureIdFromSrc(`/api/figure/${ID1}`) === ID1, 'Recognises our figure URL');
    for (const bad of [`https://evil.test/api/figure/${ID1}`, `/api/figure/${ID1}/x`, '/api/figure/123', `//api/figure/${ID1}`, `/api/img/${ID1}`, null]) {
      assert(figureIdFromSrc(bad) === null, `Rejects other image URLs (${String(bad).slice(0, 30)})`);
    }
  }

  console.log('\nBoxes and cropping');
  {
    assert(JSON.stringify(normalizeBox([100, 200, 600, 900])) === '[100,200,600,900]', 'Accepts a normal box');
    assert(JSON.stringify(normalizeBox([-50, 10.4, 1200, 900])) === '[0,10,1000,900]', 'Clamps and rounds boxes to 0–1000');
    assert(normalizeBox([500, 500, 520, 900]) === null && normalizeBox([600, 100, 100, 900]) === null, 'Rejects tiny or inverted boxes');
    assert(normalizeBox([1, 2, 3]) === null && normalizeBox('x') === null && normalizeBox([1, 2, 'a', 4]) === null, 'Rejects malformed boxes');
    assert(normalizeRotation(90) === 90 && normalizeRotation(-90) === 270 && normalizeRotation(45) === 0 && normalizeRotation('x') === 0, 'Rotation is one of 0, 90, 180, 270');
    const px = boxToPixels([0, 0, 1000, 1000], 800, 600);
    assert(px.left === 0 && px.top === 0 && px.width === 800 && px.height === 600, 'A full-page box stays inside the image');
    const mid = boxToPixels([250, 250, 750, 750], 1000, 1000);
    assert(mid.left === 225 && mid.top === 225 && mid.width === 550 && mid.height === 550, 'Adds a small margin around the box');

    const page = await sharp({ create: { width: 1000, height: 600, channels: 3, background: '#ffffff' } })
      .composite([{ input: Buffer.from('<svg width="300" height="200"><rect width="300" height="200" fill="#c00"/></svg>'), left: 100, top: 100 }])
      .jpeg()
      .toBuffer();
    const crop = await cropFigure(page, [100, 50, 600, 450], 0);
    const meta = await sharp(crop).metadata();
    assert(meta.format === 'jpeg' && meta.width === 450 && meta.height === 330, `Crops the box with its margin (${meta.width}×${meta.height})`);
    const turned = await sharp(await cropFigure(page, [100, 50, 600, 450], 90)).metadata();
    assert(turned.width === 330 && turned.height === 450, 'Turns a sideways figure upright');
  }

  console.log('\nGemini response');
  {
    const base = { raw_lines: [{ text: 'a', uncertainWords: [] }], cleaned_markdown: 'a', uncertain_words: [] };
    assert(combinedPageResponseSchema.safeParse(base).success, 'An answer without figures still parses');
    const parsed = combinedPageResponseSchema.safeParse({
      ...base,
      figures: [
        { box_2d: [100, 100, 500, 500], caption: 'Graph', text_up: 'left' },
        { box_2d: [1, 1, 2, 2], caption: 'speck', text_up: 'top' },
        { box_2d: [600, 100, 900, 900], caption: 'Tree', text_up: 'right' },
      ],
    });
    assert(parsed.success, 'An answer with figures parses');
    const figs = usableFigures(parsed.success ? parsed.data.figures : []);
    assert(figs.length === 2 && figs[0].index === 1 && figs[1].index === 3 && figs[1].rotation === 270, 'Unusable boxes are dropped and indexes still match the markers');
    assert(
      rotationForTextUp('top') === 0 && rotationForTextUp('Right') === 270 && rotationForTextUp('bottom') === 180 && rotationForTextUp('left') === 90 && rotationForTextUp('??') === 0,
      'Which way the writing faces becomes the turn that makes it upright'
    );
  }

  console.log('\nStoring figures');
  {
    const page = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    const { client, log, tables } = mockClient({
      note_figures: [{ id: 'old', image_id: 'img-1', storage_path: 'user-1/note-1/figures/old.jpg' }],
    });
    const linked = await storePageFigures(client, {
      noteId: 'note-1',
      image: { id: 'img-1', storage_path: 'user-1/note-1/1_photo.jpg' },
      page,
      figures: [
        { index: 1, box: [100, 100, 600, 600], caption: 'Graph', rotation: 0 },
        { index: 2, box: [600, 100, 900, 900], caption: 'Tree', rotation: 0 },
      ],
      log: () => {},
    });
    assert(linked.length === 2 && linked[0].index === 1 && linked[1].caption === 'Tree', 'Saves every figure and returns their ids');
    assert(log.uploads.every((p) => /^user-1\/note-1\/figures\/[0-9a-f-]{36}\.jpg$/.test(p)), 'Files go in the owner’s folder next to the photo');
    assert(log.removed.includes('user-1/note-1/figures/old.jpg') && !tables.note_figures.some((r) => r.id === 'old'), 'A retried page replaces figures from an earlier attempt');
    assert(log.inserted.every((r) => r.note_id === 'note-1' && r.image_id === 'img-1' && Array.isArray(r.box)), 'Rows record the note, page and box');

    const failing = mockClient({}, { failUpload: 'figures/' });
    const none = await storePageFigures(failing.client, {
      noteId: 'note-1',
      image: { id: 'img-1', storage_path: 'user-1/note-1/1_photo.jpg' },
      page,
      figures: [{ index: 1, box: [100, 100, 600, 600], caption: 'Graph', rotation: 0 }],
      log: () => {},
    });
    assert(none.length === 0 && failing.log.inserted.length === 0, 'A figure that fails to upload is skipped, not saved half-way');
  }

  console.log('\n/api/figure access');
  {
    const published = { id: ID1, note_id: 'pub', storage_path: 'u/pub/figures/a.jpg' };
    const draft = { id: ID2, note_id: 'draft', storage_path: 'u/draft/figures/b.jpg' };
    // The anon client only sees published rows (as RLS would); the owner sees their own.
    const anon = mockClient({ note_figures: [published], notes: [{ id: 'pub', status: 'published' }] });
    const admin = mockClient({});
    const owner = mockClient({ note_figures: [published, draft] });
    const stranger = mockClient({ note_figures: [] });

    const pub = await resolveFigure(anon.client, admin.client, async () => null, ID1);
    assert(pub?.audience === 'public' && admin.log.signed[0] === published.storage_path, 'Anyone gets a figure of a published note');
    const ownDraft = await resolveFigure(anon.client, admin.client, async () => owner.client, ID2);
    assert(ownDraft?.audience === 'owner' && owner.log.signed.includes(draft.storage_path) && !admin.log.signed.includes(draft.storage_path), 'The owner gets their draft figure, signed with their own session');
    assert((await resolveFigure(anon.client, admin.client, async () => null, ID2)) === null, 'Signed-out visitors get 404 for a draft figure');
    assert((await resolveFigure(anon.client, admin.client, async () => stranger.client, ID2)) === null, 'Another user gets 404 for a draft figure');
    assert((await resolveFigure(anon.client, admin.client, async () => owner.client, 'not-a-uuid')) === null, 'Bad ids are 404');
    const unpublished = mockClient({ note_figures: [published], notes: [{ id: 'pub', status: 'draft' }] });
    assert((await resolveFigure(unpublished.client, admin.client, async () => null, ID1)) === null, 'Re-checks the note is published before signing');
  }

  console.log('\nTurning a figure');
  {
    const page = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    const fig = { id: ID1, image_id: 'img-1', storage_path: 'u/n/figures/a.jpg', box: [100, 100, 600, 600], rotation: 270 };
    const tables = { note_figures: [fig], images: [{ id: 'img-1', storage_path: 'u/n/photo.jpg' }] };
    const { client, log } = mockClient(tables);
    const updates: Record<string, unknown>[] = [];
    const crops: number[] = [];
    const c = client as unknown as {
      from: (t: string) => Record<string, unknown>;
      storage: { from: () => Record<string, unknown> };
    };
    const baseFrom = c.from;
    c.from = (t: string) => ({
      ...baseFrom(t),
      update: (row: Record<string, unknown>) => ({ eq: async () => (updates.push(row), { error: null }) }),
    });
    const baseStorage = c.storage.from();
    c.storage.from = () => ({
      ...baseStorage,
      download: async () => ({ data: new Blob([new Uint8Array(page)]), error: null }),
    });
    const r = await rotateFigure(client, ID1, {
      preprocess: async (b: Buffer) => ({ buffer: b, width: 400, height: 400, format: 'jpeg', originalSize: b.length, processedSize: b.length }),
      crop: async (_p, _b, rot) => (crops.push(rot), Buffer.from('jpeg')),
    });
    assert(r.ok && r.rotation === 0 && crops[0] === 0 && updates[0]?.rotation === 0, 'Turning goes a quarter turn further clockwise (270 → 0)');
    assert(log.uploads.includes('u/n/figures/a.jpg'), 'The turned crop replaces the same file, so the note link stays the same');
    const left = await rotateFigure(client, ID1, {
      direction: 'left',
      preprocess: async (b: Buffer) => ({ buffer: b, width: 400, height: 400, format: 'jpeg', originalSize: b.length, processedSize: b.length }),
      crop: async (_p, _b, rot) => (crops.push(rot), Buffer.from('jpeg')),
    });
    assert(left.ok && left.rotation === 180, 'Turning left goes a quarter turn counter-clockwise (270 → 180)');
    const missing = await rotateFigure(client, ID2);
    assert(!missing.ok && missing.status === 404, 'Turning someone else’s (invisible) figure is 404');
    const bad = await rotateFigure(client, 'nope');
    assert(!bad.ok && bad.status === 400, 'Bad ids are rejected');
  }

  console.log('\nRendering');
  {
    const md = `Kruskal\n\n![Graph A to G](/api/figure/${ID1})\n\n![x](https://evil.test/a.png)\n\n![y](/api/figure/123)`;
    const html = renderNoteHtml(md, 1);
    assert(html.includes(`<img src="/api/figure/${ID1}" alt="Graph A to G" loading="lazy" decoding="async">`), 'Public pages show our figure image');
    assert(html.includes('note-figure-caption') && html.includes('Graph A to G'), 'Public pages show the caption');
    assert(
      html.includes('data-turn="left"') && html.includes('data-turn="right"') && html.includes('aria-label="Turn diagram clockwise"') && html.includes('no-print'),
      'Public pages offer view-only ↺ / ↻ buttons under each figure (hidden when printing)'
    );
    assert((html.match(/data-turn=/g) || []).length === 2, 'Only our own figure gets turn buttons, not other images');
    assert(!html.includes('evil.test') && html.includes('[image: x]') && html.includes('[image: y]'), 'Other images still show only their alt text');
    const review = renderToStaticMarkup(createElement(FlaggedMarkdown, { content: md, onFigureRemove: () => {} }));
    assert(review.includes(`src="/api/figure/${ID1}"`) && review.includes('Remove figure') && !review.includes('evil.test'), 'The review page shows the figure with a Remove button');
    const turning = renderToStaticMarkup(
      createElement(FlaggedMarkdown, { content: md, onFigureRotate: () => {}, figureVersions: { [ID1]: 2 }, busyFigures: new Set([ID1]) })
    );
    assert(turning.includes(`src="/api/figure/${ID1}?v=2"`) && turning.includes('Turning…') && !turning.includes('↻'), 'After a turn the new image loads; the buttons are hidden while turning');
    const idle = renderToStaticMarkup(createElement(FlaggedMarkdown, { content: md, onFigureRotate: () => {} }));
    assert(idle.includes('↺') && idle.includes('↻') && idle.includes('Turn figure counter-clockwise'), 'Both turn directions are offered');
    const readOnly = renderToStaticMarkup(createElement(FlaggedMarkdown, { content: md }));
    assert(!readOnly.includes('Remove figure'), 'No Remove button when read-only');
    assert(!excerpt(md).includes('Graph') && excerpt(md).startsWith('Kruskal'), 'Note previews leave figures out');
  }

  console.log('\nVerify and scoring ignore figures');
  {
    const lines = [{ text: 'Min Cost = 21', uncertainWords: [] }];
    const v = verifyAndFlag(lines, `Min Cost = 21\n\n![Weighted graph with vertices](/api/figure/${ID1})`);
    assert(v.flaggedCount === 0, 'Captions and figure ids are not flagged as changed words or numbers');
    assert(tokenizeForScoring(`Min Cost\n[[figure:1]]\n![Graph](/api/figure/${ID1})`).join(' ') === 'min cost', 'The accuracy score ignores figures and markers');
  }

  console.log(`\nFigure Test Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
