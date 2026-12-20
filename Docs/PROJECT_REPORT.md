# ClassLeaf: Project Report

What was built, how it was tested, and what the tests found. Covers Phases 1–8, up to 19 Dec 2026.

- **Live site:** https://classleaf.tricerolabs.com
- **Repository:** github.com/Maaya1001/ClassLeaf (one pull request per phase, #1–#6)
- **Stack:** Next.js 16 (App Router, Turbopack), Supabase (Postgres, Auth, Storage, RLS), Google Gemini (`gemini-3.5-flash-lite`, falling back to `gemini-3.8-flash`), sharp, Vercel.

---

## 1. What ClassLeaf does

Students pass photos of handwritten notes around group chats. The photos are often blurry or sideways, and misread words get learned wrongly. ClassLeaf turns those photos into a clean, shared class notebook at a permanent link.

**Student (signed in):**
1. Sign up with a permanent username, then create a notebook (e.g. "Complier Design").
2. Take photos with the phone camera, or choose files. Each photo is checked for blur, darkness, glare and size before upload.
3. Gemini reads each page. Words it isn't sure about are flagged as `[?word?]`, never silently changed.
4. On the review page the student checks each flag (Keep or Edit), edits the text if needed, and fixes any cropped diagrams (turn or remove).
5. Publish. The note gets a permanent link such as `/maya/complier-design/lecture-notes-dec-4`.

**Reader (no account):** opens the link and reads the notebook or a single note, in light or dark mode, with the original photos, diagrams, a table of contents, Share and Print / PDF.

**The loop in one line:** sign up → create notebook → photograph pages → AI transcribes → review flags → publish → share link → classmates read.

---

## 2. How it fits together

```
Phone / browser
  │  photos (checked for clarity in the browser first)
  ▼
POST /api/upload ──► Supabase Storage (private "note-images" bucket, one folder per user)
  │                  notes, images, jobs, job_pages rows
  ▼
POST /api/jobs/[id]/process   (resumable; re-called until every page is done)
  │  preprocess (sharp: rotate, resize, normalise)
  │  quality gate
  │  Gemini: one combined call per page → raw lines, cleaned markdown,
  │          uncertain words, diagram boxes
  │  verify & flag (catches words the model silently changed)
  │  crop diagrams → note_figures + storage
  ▼
Draft note ──► Review page (owner only) ──► Publish
                                              │
                                              ▼
              Public pages /[username]/[project]/[note]  (cached, regenerated on change)
              /api/img/[id] and /api/figure/[id]: serve photos and diagrams
              only for published notes (or to the owner)
```

---

## 3. Phase by phase

### Phase 1: Foundation (committed directly to main)
- Design tokens, fonts and light/dark theme, plus an environment schema that is checked at startup.
- Database: `profiles`, `notebooks`, `notes`, `images` with Row Level Security, and a private storage bucket.
- Auth with Supabase SSR cookies, session middleware and protected routes.
- Landing page, sign-up/login, dashboard, create notebook.
- Usernames: live availability check, a reserved-name list, and usernames are permanent (a database trigger blocks changes).
- **Fix:** an RLS policy recursion, broken with `security definer` helper functions.

### Phase 2: Upload (committed directly to main)
- Upload endpoint with image validation (JPEG, PNG, WEBP, HEIC, max 10 MB, max 10 pages) and per-user abuse limits.
- `jobs` table, job status API, draft deletion, and the upload screen with page reordering.

### Phase 3: AI pipeline (PR #1)
- Five stages: preprocess, quality gate, extract, clean, verify.
- First built on Groq, then **moved to Gemini**, with a "combined" mode (one call per page) and automatic model fallback.
- Reliability:
  - each page is saved as it finishes, and an interrupted job resumes where it stopped;
  - 24-hour page caps per user (60) and overall (200);
  - one shared Gemini pacer across all jobs, so rate limits are respected;
  - retry with backoff on 429/500/503 and network errors.
- Verification compares the model's cleaned text with what it read and flags silent word changes.

### Phase 4: Review and publish (PR #2)
- Review workspace: the formatted note beside the original photos, plus a flag counter ("N words to check" → "All words checked · Ready to publish").
- Flags can be kept or edited. There's an "Edit text" tab and Save draft.
- Publish, unpublish and delete. If flags are still unchecked, publishing asks for confirmation and lists them.
- Safe markdown rendering (raw HTML stripped, sanitised allowlist) with KaTeX math.

### Phase 5: Public notebook (PR #3)
- Public notebook page and single-note page with previous/next links.
- Stable slugs: a note keeps its link after a rename or an unpublish and republish.
- Cached pages, regenerated the moment a note is published, edited, unpublished or deleted.
- `/api/img/[id]` checks the note is published, then redirects to a fresh 10-minute signed link, so no expiring links are stored in cached pages.
- Open Graph link previews with a generated preview image for WhatsApp and Telegram. Pages are hidden from search engines (`PUBLIC_PAGES_NOINDEX`).
- Styled 404s for a missing user, a missing notebook, a draft-only notebook and reserved paths.
- **Broken flag repair:** the model sometimes writes malformed flags (`[?U? \text{First}(C)]`, `[?word]`, an unclosed `[?word?`). `repairMarkers` turns them into proper flags on save, on the review page and on publish.

### Phase 6: Polish, security, deploy, accuracy (PR #4)
- Every screen has loading, empty and error states.
- Keyboard navigation and visible focus work; dialogs trap focus and close on Escape.
- WCAG AA contrast in both themes.
- No sideways scrolling at 390px wide.
- Security pass (see section 5) and security headers.
- Deployed to Vercel with the custom domain `classleaf.tricerolabs.com`. The deployment steps are in the README.
- Smoke test script and accuracy harness (`npm run eval`).
- Prompt changes that took word accuracy from 86–90% to 96.5% (see section 7).
- **Email confirmation:** the code handles both settings ("Check your email" screen and an `/auth/confirm` page). Confirmation is **off** for now, because Supabase's built-in email only reaches team members. Custom SMTP was deferred because the domain is shared with another app.

### Phase 7: Diagram figures (PR #5)
- Gemini returns a box for each drawing (graph, tree, flowchart, sketch) in the same request, so there are no extra API calls.
- The pipeline crops the drawing, stores it as `<owner>/<note>/figures/<id>.jpg` with a `note_figures` row, and places it in the note where it was drawn.
- Tables and written lines always stay as text. Words inside a flowchart are still transcribed.
- **Review page:** ↺ / ↻ re-cut the figure from the original photo a quarter turn either way, and Remove takes it out of the note.
- **Public pages:** readers get view-only ↺ / ↻, which aren't saved and are hidden when printing.
- `/api/figure/[id]`: published figures are public; draft figures are owner-only. Deleting a note deletes its figure files.

### Phase 8: Camera capture and clarity check (PR #6)
- **Take photo** (opens the back camera) and **Take next page** show only on phones and tablets. iPads are detected even though they report a Mac browser. Computers see **Choose files** and drag-and-drop.
- Each photo is checked in the browser before upload for blur (variance of the Laplacian), darkness, glare and very small photos.
- An unclear photo is marked **Unclear** with advice. **Retake photo** replaces it in the same page position, or **Keep anyway** accepts it. Upload waits until every marked photo is resolved, so a bad photo never costs a Gemini request.
- Public link labels now show the real domain (`classleaf.tricerolabs.com/...`) in place of the hard-coded `classleaf.com`.

---

## 4. Database

| Migration | Adds |
|---|---|
| `20261115000000_phase1_foundation` | profiles, notebooks, notes, images, RLS, private `note-images` bucket |
| `20261115010000_phase2_upload` | jobs, `notes.updated_at` trigger |
| `20261204000000_phase3_pipeline_reliability` | job_pages, `gemini_rate_limiter`, `claim_gemini_slot`, `count_pages_uploaded_since` (service-role only) |
| `20261207000000_phase5_public_notes` | `notes.slug` (stable, unique per notebook) and backfill |
| `20261220000000_phase7_note_figures` | `note_figures` with owner and published-read policies |

Each has a matching `.down.sql`. All five are applied to the production project.

---

## 5. Security checklist (Phase 6 review, still true after Phases 7–8)

- ✅ Every state-changing route is POST-only, checks the session with `auth.getUser()`, and validates input with zod.
- ✅ The `Origin` header is checked on every state-changing route; Next.js checks it on server actions. Requests from another site get 403.
- ✅ No secret reaches the browser. Only `NEXT_PUBLIC_SUPABASE_URL`, the anon key and the site URL are public. The service key and Gemini key are server-only and marked Sensitive in Vercel.
- ✅ RLS is on for every table. Storage policies limit each user to their own folder.
- ✅ Photos and diagrams are never public files. They are served through `/api/img` and `/api/figure`, which check that the note is published (or that the requester is the owner) and then sign a short-lived link.
- ✅ Security headers: Content-Security-Policy, X-Frame-Options DENY, nosniff, Referrer-Policy, Permissions-Policy, HSTS.
- ✅ Note HTML is sanitised; KaTeX runs with trust off; remote images in notes are shown as text only.
- ✅ Public pages are `noindex` by default.
- ⚠ Signups aren't email-verified while confirmation is off. The upload page caps limit how much Gemini a fake account can use. CAPTCHA (Cloudflare Turnstile) and custom SMTP are the planned fix.

---

## 6. Automated tests

Run everything with `npm test` (8 suites). **Current result: 431 passed, 0 failed.** Typecheck (`tsc`), lint (`eslint`) and `next build` are clean.

| Suite | Tests | What it covers |
|---|---|---|
| `test-validations.ts` | 62 | Usernames (invalid, reserved), sign-up and notebook schemas, image type, size and count limits |
| `test-pipeline.ts` | 84 | Quality gate, extract schemas, verify & flag (silent changes, uncertain words), prompts, retry and backoff, Gemini client (mocked), error classes and fallback, call pacing, combined mode |
| `test-reliability.ts` | 68 | A failed middle page keeps its neighbours in order; all pages failing; double-running a job; time-budget stop and resume; 24h caps; startup env validation; shared Gemini pacer; figures in the pipeline |
| `test-review.ts` | 65 | Marker helpers, safe markdown, save draft (owner only), other users blocked, publish (confirmation, marker stripping), unpublish and delete (photos and figures removed), KaTeX, broken flag repair |
| `test-public.ts` | 64 | Slugs, reserved paths, signed-out RLS read model (drafts never visible), `/api/img` authorisation, stable slug on publish, noindex and link previews, read-only renderer |
| `test-eval.ts` | 17 | Accuracy scorer: alignment, error types, run averaging, baseline comparison |
| `test-figures.ts` | 58 | Box normalising and cropping (incl. rotation), Gemini figure schema, storing figures, `/api/figure` access rules, turning (both ways), rendering on review and public pages, verify and scoring ignore figures |
| `test-clarity.ts` | 13 | Sharp, slightly soft, blurry, dark, washed-out and tiny photos; phone, iPad, Mac, Windows and touch-laptop detection |

How the total grew: 319 (Phase 5) → 334 (flag repair) → 351 (Phase 6 harness) → 418 (Phase 7) → 431 (Phase 8).

---

## 7. Accuracy evaluation

**Method:** 10 real notebook photos (compiler design: YACC, LEX, syntax errors, grammars, LL(1) parsing) with typed expected text in `eval-data/` (not committed). `npm run eval` runs each photo through the real pipeline twice, scores word-level accuracy, and compares it with a saved baseline. It **fails** if accuracy drops more than 2 points. The scorer ignores formatting (LaTeX commands, list numbers, headings, figures), so only real word errors count.

### Before and after (Phase 6)

| | Word accuracy |
|---|---|
| Before (old prompts, two-call mode) | **86–90%** (one run fell to 0% on page01, when it invented 8 lines from text showing through the page) |
| Same photos, single-call mode | 94% |
| **After changes A + B + C** | **94–96.5%** (baseline saved at 96.5%) |

**Most common errors before:**
1. Added text: 24–42 words per run (made-up headings and explanations, show-through text).
2. ε read as "e": 9–10 per run.
3. Technical words "corrected": compiler → complex, grammar → grammars, parsing → pausing.
4. Changed or dropped content ("GfG!" → "Hello!", a dropped bullet).

**Changes applied (approved):**
- **A.** Cleanup prompt: format only, never add text, keep every item, never change technical terms or code.
- **B.** Transcription prompt: ignore show-through writing; write ε, →, ∪ and $ as written.
- **C.** Default to single-call (`combined`) mode: more accurate, half the Gemini requests, 73s vs 123s for 10 pages.

**After:** added text fell from 24–42 to 2 words, ε errors fell from 9–10 to 0, and invented lines stopped. Still wrong: a few "fixed" words (compiler → complex) on hard-to-read pages.

### Phase 7 regression caught by the harness
The first figure prompt failed the harness at **90.8%**: it cropped the LL(1) parsing table as a picture (page09 at 67%) and dropped the words from the YACC flowchart. After telling the model that tables stay text and flowchart words are still written out, the harness **passed at 95.9%** (vs 96.5%). page05's dip in that run was an added line of text in a run with no figures, which is normal run-to-run variation.

### Second set (diagram-heavy, algorithms)
11 photos (TSP, knapsack, job sequencing, Dijkstra, spanning trees, Kruskal), scored against answer keys typed from the photos: **78.5%**. The weak spots are numbers in matrices and paths (TSP 29.5%, brute force 48.6%) and a skipped formula line. Written sentences score 85–98%. This set is not yet a saved baseline; its answer keys need a check against the notebook first.

### Clarity check thresholds (Phase 8)
Set from the same 21 real photos plus blurred copies. Sharp photos scored 930–6,300, a slight but readable blur 200 or more, and an unreadable blur 138 or less. The "blurry" line is 150.

---

## 8. Manual and end-to-end tests

| When | Test | Result |
|---|---|---|
| Phase 5 | Live publish → visible → unpublish on the Dec 4 draft, production build | Appeared on the cached page in 1–2s with all 6 photos; after unpublish the page and photos returned 404 while Dec 7's photos kept working ✓ |
| Phase 5 | Mobile Lighthouse on the public pages | Top issues fixed (contrast, repeated title, render cost of math-heavy notes) |
| Phase 5 | Merge check before PR #3: production build, every route | All pages, 404s, photos, preview image, noindex ✓ |
| Phase 6 | Smoke test `scripts/smoke.ts` (13 steps): site up, login, dashboard guard, create notebook, upload, AI to draft, review, draft hidden, publish, public notebook, note and photo, unpublish, clean-up | All 13 pass locally ✓ (signup checked separately: Supabase's email rate limit blocked one run) |
| Phase 6 | Signup with "Confirm email" off | Goes straight to the dashboard ✓ |
| Phase 6 | Live site after deploy (read-only) | Headers, pages, 404s, photos, origin check (403) and username check all ✓ |
| Phase 7 | End-to-end on the Kruskal page with a test account | Graph cropped into the note; owner 302 and public 404 while draft; turn re-cuts from the original; other-site 403, signed-out 401; delete removes figure rows and files ✓ |
| Phase 7 | Reader turn buttons, production build at desktop and 390px | Sideways graph upright in one tap, fits the column, no sideways scrolling ✓ |
| Phase 8 | Upload screen at computer and phone size | No camera on a computer; Take photo / From gallery on a phone; blurry page flagged and upload blocked; replace keeps the page position; Retake opens the camera ✓ |
| Phase 8 | **On a real phone (by the owner)** | Camera opens and works ✓ |
| Phase 8 | Live site after PR #6 | All pages, photos, turn route (401), headers and real domain labels ✓ |

---

## 9. Problems found and fixed along the way

| Problem | Found by | Fix |
|---|---|---|
| RLS policy recursion | Phase 1 testing | `security definer` helpers |
| Groq rate limits and token limits | Phase 3 runs | Moved to Gemini with pacing and fallback |
| Broken flag `[?U? …]` published as raw text | Phase 5 live test | `repairMarkers` on save, review and publish |
| Slug backfill bumped `updated_at` | Phase 5 migration | Trigger paused during backfill |
| Model invented 8 lines from show-through text | Phase 6 eval | Prompt rule B and single-call mode |
| Scorer counted LaTeX words as errors (79.6% vs 90.0%) | Phase 6 eval | Formatting-aware scoring |
| Signup bounced back to login | Phase 6 smoke test | "Check your email" flow; confirmation turned off for now |
| Live site couldn't reach the database | Phase 6 live check | Vercel `NEXT_PUBLIC_SUPABASE_URL` had quote marks, then fixed |
| Live photos returned 404 | Phase 6 live check | `SUPABASE_SERVICE_KEY` re-entered without quotes |
| Unused `SUPABASE_JWT_SECRET` stored in Vercel | Phase 6 env review | Deleted |
| Figure rotation applied before the crop | Phase 7 tests | Crop and rotate in two steps |
| Tables cropped as pictures (page09 at 67%) | Phase 7 eval harness | Prompt: tables stay text |
| AI guesses the direction of sideways drawings wrong | Phase 7 real runs | ↺ / ↻ buttons for owners and readers |
| `npm run eval -- --flags` breaks in PowerShell | Phase 6 | Run `npx tsx scripts/eval.ts` directly; `--from latest` |
| Hard-coded `classleaf.com` labels | Phase 8 | Labels read the domain from `NEXT_PUBLIC_SITE_URL` |
| Upload previews' object URLs revoked while still shown | Phase 8 review | Revoke only when leaving the page |

---

## 10. Known limits and next steps

- **Email confirmation is off.** Before a wide launch, set up custom SMTP (e.g. Resend) and Cloudflare Turnstile, then turn confirmation back on. The code already supports it.
- **Numbers in matrices and paths** are the weakest part of transcription (set2 at 78.5%). Saving set2 as a second baseline would track that.
- **Diagram direction** on sideways photos is often guessed wrong; owners fix it with ↺ / ↻.
- **HEIC photos** are only clarity-checked in Safari.
- **One shared Supabase project** serves both local development and the live site, so local tests write live data. A separate production project is in the README if needed.
- **No notebook delete** yet; the smoke test leaves empty `smoke-test-…` notebooks on the test account.
- **Answer keys** for the eval sets were typed from the photos and should be checked against the real notebook.

---

## 11. How to run the checks

```powershell
npm test
```
```powershell
npx tsc --noEmit
```
```powershell
npx eslint .
```
```powershell
npm run eval
```
```powershell
npx tsx scripts/smoke.ts
```
For the live site, set `$env:SMOKE_BASE_URL='https://classleaf.tricerolabs.com'` first (see README → Smoke Test). The eval uses 20 Gemini requests per run, and the smoke test uses 1.
