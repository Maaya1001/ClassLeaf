# ClassLeaf — Shared Handwritten Class Notebooks

ClassLeaf turns handwritten lecture notes into clean, shareable web notebooks. Notebook owners photograph lecture notes, a five-stage AI pipeline extracts and cleans the text while flagging uncertain handwriting, owners review and publish, and classmates read the notebooks at `/<username>/<project>` without logging in.

---

## Quick Setup (< 10 Steps)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/Maaya1001/ClassLeaf.git
   cd ClassLeaf
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Configure environment variables:**
   Create a `.env.local` file from `.env.example`:
   ```bash
   cp .env.example .env.local
   ```
   Fill in your Supabase credentials and server-only Gemini AI variables:
   ```env
   NEXT_PUBLIC_SUPABASE_URL=https://<your-project-id>.supabase.co
   NEXT_PUBLIC_SUPABASE_ANON_KEY=<your-anon-key>
   SUPABASE_SERVICE_ROLE_KEY=<your-service-role-key>

   # Gemini AI Pipeline (server-only, never prefix with NEXT_PUBLIC_)
   GEMINI_API_KEY=<your-gemini-api-key>
   GEMINI_VISION_MODEL=gemini-3.5-flash-lite
   GEMINI_FALLBACK_MODEL=gemini-3.8-flash
   GEMINI_MIN_INTERVAL_MS=6500
   PIPELINE_MODE=combined

   # Rolling 24-hour upload page caps (server-only)
   MAX_PAGES_PER_USER_PER_DAY=60
   GLOBAL_DAILY_PAGE_CAP=200

   # Base URL used for share links, preview cards and email links
   NEXT_PUBLIC_SITE_URL=http://localhost:3000
   ```
   *(Aliases `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_KEY` are also automatically recognized).*

   `GEMINI_API_KEY` and `SUPABASE_SERVICE_ROLE_KEY` (or `SUPABASE_SERVICE_KEY`) are **required**: the server validates them at startup (`src/instrumentation.ts`) and refuses to start if they are missing, logging only the missing variable names. `next build` skips this check, so builds work without runtime secrets.

4. **Run the Database Migration in Supabase:**
   In your [Supabase Dashboard](https://supabase.com/dashboard) -> **SQL Editor**, open and execute the contents of:
   ```
   supabase/migrations/20261115000000_phase1_foundation.up.sql
   supabase/migrations/20261115010000_phase2_upload.up.sql
   supabase/migrations/20261204000000_phase3_pipeline_reliability.up.sql
   supabase/migrations/20261207000000_phase5_public_notes.up.sql
   ```
   *(To roll back, run the matching `.down.sql` files in reverse order).*

5. **Start the development server:**
   ```bash
   npm run dev
   ```

6. **Open the application:**
   Navigate to [http://localhost:3000](http://localhost:3000) in your browser.

7. **Sign up & create your first notebook:**
   - Go to [http://localhost:3000/signup](http://localhost:3000/signup)
   - Choose a unique handle (e.g. `alice`)
   - Click **Create account** -> You will be redirected to the dashboard
   - Click **New notebook** to create your first class notebook.

---

## Row Level Security (RLS) Test Checklist

Run the following checks directly in the Supabase SQL Editor or via authenticated client calls:

- [ ] **Profiles Public Read:** An unauthenticated visitor can query `select username from profiles;` and receive all public usernames.
- [ ] **Profiles Owner Mutation Only:** An authenticated user can update their profile; non-owners or unauthenticated visitors cannot update another user's profile row.
- [ ] **Username Immutability:** Attempting `update profiles set username = 'newname' where id = auth.uid();` triggers an exception (`Username is permanent and cannot be modified`).
- [ ] **Notebooks Owner Isolation:** User A can read, insert, update, and delete notebooks where `owner_id = user_a.id`.
- [ ] **Notebooks Reader Isolation:** User B cannot view User A's notebook unless it contains at least one note with `status = 'published'`.
- [ ] **Notes Owner Full Access:** The owner can access draft and published notes inside their notebooks.
- [ ] **Notes Public Read:** Public/unauthenticated readers can only select notes where `status = 'published'`.
- [ ] **Images Storage Folder Isolation:** Authenticated users can only upload and delete files under `note-images/<auth.uid>/*`. Access to other user folders is rejected by storage RLS.
- [ ] **Jobs Owner Only:** Only the notebook owner can view and mutate jobs belonging to their notebooks.
- [ ] **Job Pages Owner Only:** Only the owner of the job's notebook can view and mutate `job_pages` rows.
- [ ] **Service-Role-Only Functions:** `claim_gemini_slot` and `count_pages_uploaded_since` cannot be executed by `anon` or `authenticated` users; `gemini_rate_limiter` is not readable by them.

---

## Phase 1 Manual Test Checklist

- [ ] **Theme Toggle:** Toggle between Light and Dark mode using the sun/moon icon in the header; verify preference persists on refresh.
- [ ] **Live Username Availability:** Type `@admin` (reserved) -> rejected. Type `@-alice` or `@alice-` -> rejected. Type `@alice` -> shows green "Available" pill and preview `classleaf.tricerolabs.com/alice`.
- [ ] **Sign Up:** Register a new user with valid email, password, and username. Verify redirect to `/dashboard`.
- [ ] **Session Persistence:** Refresh `/dashboard` -> user remains logged in via `@supabase/ssr` cookies.
- [ ] **Create Notebook:** Open modal, enter title and slug, submit -> card appears in the dashboard.
- [ ] **Sign Out:** Click "Sign out" -> session cleared, redirected to `/login`.
- [ ] **Protected Routes:** Visit `/dashboard` while signed out -> redirected to `/login?redirectTo=/dashboard`.
- [ ] **Public Route 404:** Visit `/<non-existent-user>/<non-existent-project>` -> renders Next.js 404 page.

---

## Deploying to Production (Vercel + Supabase)

Production uses its **own Supabase project**, separate from development, so test data and keys never mix. Nothing below touches your development project.

### 1. Create the production Supabase project
1. In the [Supabase Dashboard](https://supabase.com/dashboard), click **New project**. Pick a region close to your readers and save the database password somewhere safe.
2. Open **Project Settings → API** and copy the **Project URL**, the **anon public** key and the **service_role** key. You'll paste them into Vercel in step 3.

### 2. Apply the migrations
In the production project, open **SQL Editor** and run each file below, **in this order**, one at a time:
```
supabase/migrations/20261115000000_phase1_foundation.up.sql
supabase/migrations/20261115010000_phase2_upload.up.sql
supabase/migrations/20261204000000_phase3_pipeline_reliability.up.sql
supabase/migrations/20261207000000_phase5_public_notes.up.sql
supabase/migrations/20261220000000_phase7_note_figures.up.sql
```
Then check:
- **Table Editor:** `profiles`, `notebooks`, `notes`, `images`, `jobs`, `job_pages`, `gemini_rate_limiter` and `note_figures` exist, each marked "RLS enabled".
- **Storage:** a bucket named `note-images` exists and is **Private**.

### 3. Create the Vercel project
1. In [Vercel](https://vercel.com/new), click **Add New → Project** and import the `ClassLeaf` GitHub repository. The framework is detected as **Next.js**; keep the default build settings.
2. Set the **Production Branch** to `main` (Settings → Git).
3. Under **Settings → Environment Variables**, add these for the **Production** environment:

   | Name | Value |
   |---|---|
   | `NEXT_PUBLIC_SUPABASE_URL` | production Project URL |
   | `NEXT_PUBLIC_SUPABASE_ANON_KEY` | production anon key |
   | `SUPABASE_SERVICE_ROLE_KEY` | production service_role key (keep **Sensitive** on) |
   | `GEMINI_API_KEY` | your Gemini key (keep **Sensitive** on) |
   | `GEMINI_VISION_MODEL` | `gemini-3.5-flash-lite` |
   | `GEMINI_FALLBACK_MODEL` | `gemini-3.8-flash` |
   | `GEMINI_MIN_INTERVAL_MS` | `6500` |
   | `PIPELINE_MODE` | `combined` |
   | `MAX_PAGES_PER_USER_PER_DAY` | `60` |
   | `GLOBAL_DAILY_PAGE_CAP` | `200` |
   | `NEXT_PUBLIC_SITE_URL` | `https://<your-domain>` (no trailing slash) |

   Never give the service_role key or the Gemini key a `NEXT_PUBLIC_` prefix.
4. Click **Deploy**. The AI processing route (`/api/jobs/[id]/process`) runs for up to 180 seconds; this works with Vercel's default Fluid Compute. If a deploy log warns about the maximum duration, turn on Fluid Compute under **Settings → Functions**.

### 4. Connect your domain
1. In Vercel, open **Settings → Domains** and add your domain or subdomain, e.g. `notes.example.com`.
2. At your DNS provider, add the record Vercel shows. For a subdomain this is a `CNAME` pointing to `cname.vercel-dns.com`; for a root domain it's an `A` record to `76.76.21.21`. HTTPS is issued automatically once DNS resolves.
3. If the domain differs from what you set earlier, update `NEXT_PUBLIC_SITE_URL` and **redeploy** (Deployments → ⋯ → Redeploy). The variable is baked into the build.

### 5. Configure Supabase Auth for the domain
In the production Supabase project, open **Authentication → URL Configuration**:
- **Site URL:** `https://<your-domain>`
- **Redirect URLs:** add `https://<your-domain>/auth/confirm`

Under **Authentication → Providers → Email**, decide whether to require email confirmation:
- **On (recommended):** new users get a confirmation email whose link lands on `/auth/confirm` and signs them in. Supabase's built-in mail service only sends a few emails per hour, and only to your project's team members, so set up **custom SMTP** (Authentication → Emails → SMTP Settings) before inviting real users.
- **Off:** sign-up signs users in immediately.

### 6. Verify the deployment
Run the smoke test against production (see below), then open `https://<your-domain>/<username>/<notebook>` on a phone.

Public notebook pages are hidden from search engines by default. To allow indexing, set `PUBLIC_PAGES_NOINDEX = false` in `src/lib/constants/public.ts` and redeploy.

---

## Smoke Test

`scripts/smoke.ts` drives the real app over HTTP. It runs signup, login, create notebook, upload, AI processing, the review page, a check that the draft stays hidden, then publish, public view (page, note and photo), unpublish, and a check that the note is gone. It finishes by deleting the test note.

```bash
# local (npm run build && npm run start in another terminal)
SMOKE_EMAIL=you@example.com SMOKE_PASSWORD='…' npx tsx scripts/smoke.ts

# production
SMOKE_BASE_URL=https://<your-domain> SMOKE_EMAIL=… SMOKE_PASSWORD='…' npx tsx scripts/smoke.ts
```
- `SMOKE_EMAIL` / `SMOKE_PASSWORD`: an existing, confirmed account the test uses.
- `SMOKE_SIGNUP_EMAIL` (optional): an address template for testing account creation, e.g. `you+smoke{n}@gmail.com`. `{n}` becomes a unique number. Supabase rejects reserved domains such as `example.com`.

On PowerShell, set the variables first, e.g. `$env:SMOKE_BASE_URL='https://<your-domain>'`.

Each run leaves one empty notebook named `smoke-test-<id>` (there's no notebook delete yet) and uses one Gemini call. The script exits with code 1 if any step fails.

## Accuracy Test

`npm run eval` measures how well the AI reads handwriting. It sends each photo in `eval-data/` through the real pipeline, scores word accuracy against the matching `.txt` file, compares the result with a saved baseline and ends with **PASS** or **FAIL**.

```bash
npm run eval                          # 2 runs, combined mode (about 20 Gemini requests for 10 photos)
npm run eval -- --runs 3              # more runs give a steadier average
npm run eval -- --mode separate       # test the two-call pipeline
npm run eval -- --max-drop 1          # fail on a smaller drop (default: 2 points)
npm run eval -- --from latest --save-baseline   # keep the last run as the baseline (no Gemini calls)
npm run eval -- --from eval-report-x.json   # re-score saved reports, no Gemini calls
```
- **PowerShell:** it drops the `--`, so options don't reach the script. Run it directly instead, e.g. `npx tsx scripts/eval.ts --dir eval-data/set2 --runs 3`.
- **Test data:** pairs such as `page01.jpg` + `page01.txt` (the exact text on the page). `eval-data/` is not committed.
- **Score:** 1 − (substituted + missing + extra words) / expected words. Formatting such as LaTeX commands, headings and list numbers is ignored.
- **Result:** FAIL means overall accuracy fell more than `--max-drop` points below the baseline, or a photo could not be processed in any run. The exit code is 1, so it can gate a prompt change.
- **Report:** `eval-data/eval-summary.md` has overall and per-photo accuracy, the change from the baseline, warnings and the most common error types.
- **Baseline:** `eval-data/eval-baseline.json` stores the AI output, not the scores, so correcting a `.txt` file re-scores the baseline too.

Typical workflow for a prompt change: edit `src/lib/pipeline/prompts.ts`, run `npm run eval`, and keep the change only if it passes. Save a new baseline once you're happy with it.

---

---

## Taking Photos

- **Camera:** on phones and tablets the upload screen shows **Take photo**, which opens the back camera, and **Take next page** for each following page. On computers that button is hidden (it would only open a file picker), so they see **Choose files** and drag-and-drop.
- **Clarity check:** each photo is checked in the browser before upload. A blurry, too dark, washed-out or very small photo is marked **Unclear** with advice, and **Retake photo** (or **Choose another** on a computer) replaces it in the same place. **Keep anyway** accepts it. Upload waits until every marked photo is retaken or kept, so a bad photo doesn't use a Gemini request.
- The limits are in `src/lib/upload/clarity.ts`, set from real notebook photos. HEIC photos that a browser can't read are not checked.

---

## Diagram Figures

When a page has a drawing (a graph, tree, flowchart, chart or sketch), the AI returns its position along with the text. The pipeline crops it from the page photo and places it in the note where it was drawn, as `![caption](/api/figure/<id>)`. It uses no extra Gemini requests.

- **Storage:** crops are saved next to the page photo in the private `note-images` bucket (`<owner>/<note>/figures/<id>.jpg`). The `note_figures` table records each one.
- **Access:** `/api/figure/<id>` serves a figure to anyone only when its note is published, and to the signed-in owner while it's a draft. Any other image in a note is shown as its alt text only.
- **Review page:** each figure has **↺ / ↻** (a quarter turn either way, re-cut from the original photo, for sideways pages the AI misread) and **Remove figure** (takes it out of the note; save the draft to keep it).
- **Public pages:** readers get **↺ / ↻** under each figure too. These turn it in that reader's view only; nothing is saved, and they're hidden when printing.
- **Accuracy test:** figures and their captions are ignored when scoring.
- **Deleting a note** removes its figure files too.

---

## Security Notes

- Every state-changing route is `POST`-only, checks the session with `supabase.auth.getUser()`, validates input with zod, and rejects requests whose `Origin` doesn't match the host. Server actions get Next.js's built-in Origin check.
- RLS is enabled on every table. The `note-images` bucket is private: readers only ever see photos through `/api/img/<id>`, which checks the note is published before signing a 10-minute link.
- Security headers (`next.config.ts`): `Content-Security-Policy` (framing, plugins, `<base>` and form targets), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy` and HSTS.
