/**
 * Accuracy harness: one command that transcribes the eval photos, scores them,
 * compares the result with a saved baseline and ends with PASS or FAIL.
 *
 *   npm run eval                          2 runs in the default (combined) mode
 *   npm run eval -- --runs 3              more runs = steadier average
 *   npm run eval -- --mode separate       test the two-call pipeline instead
 *   npm run eval -- --max-drop 1          stricter: fail on a 1-point drop
 *   npm run eval -- --save-baseline       make this run the new baseline
 *   npm run eval -- --from a.json,b.json  re-score saved reports (no Gemini calls)
 *   npm run eval -- --from latest --save-baseline   keep the last run as the baseline
 *
 * Every run calls the real pipeline: 1 Gemini request per photo in combined
 * mode, 2 in separate mode, counted against the daily Gemini quota.
 *
 * Writes eval-data/eval-summary.md. Exit code 1 on FAIL, so it can gate a
 * prompt change. The baseline (eval-data/eval-baseline.json) stores the AI
 * outputs, not scores, so it is re-scored against the current .txt files and
 * stays comparable when an expected text is corrected.
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { tokenizeForScoring } from './eval-text';
import { compareToBaseline, scorePhoto, summarizeRuns, type RunScore, type RunsSummary } from './eval-score';

type Mode = 'combined' | 'separate';
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.heic'];

interface ReportRow {
  fileName: string;
  mode: string;
  output: string;
}
interface Report {
  timestamp?: string;
  model?: string;
  perPhoto: ReportRow[];
}
interface Baseline {
  createdAt: string;
  mode: Mode;
  model: string;
  runs: { label: string; photos: { fileName: string; output: string }[] }[];
}

function parseArgs(argv: string[]) {
  const opts = { dir: 'eval-data', runs: 2, mode: 'combined' as Mode, maxDrop: 2, saveBaseline: false, from: [] as string[] };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split('=', 2) as [string, string | undefined];
    const value = () => inline ?? argv[++i];
    // a bare folder path also works: `npx tsx scripts/eval.ts eval-data/set2`
    if (!flag.startsWith('--') && fs.existsSync(argv[i]) && fs.statSync(argv[i]).isDirectory()) opts.dir = argv[i];
    else if (flag === '--runs') opts.runs = Number(value());
    else if (flag === '--mode') opts.mode = value() as Mode;
    else if (flag === '--max-drop') opts.maxDrop = Number(value());
    else if (flag === '--dir') opts.dir = value();
    else if (flag === '--from') opts.from = value().split(',').map((s) => s.trim()).filter(Boolean);
    else if (flag === '--save-baseline') opts.saveBaseline = true;
    else throw new Error(`Unknown option "${argv[i]}". See the comment at the top of scripts/eval.ts.`);
  }
  if (!Number.isInteger(opts.runs) || opts.runs < 1 || opts.runs > 5) throw new Error('--runs must be 1–5.');
  if (opts.mode !== 'combined' && opts.mode !== 'separate') throw new Error('--mode must be combined or separate.');
  if (!Number.isFinite(opts.maxDrop) || opts.maxDrop < 0) throw new Error('--max-drop must be a number ≥ 0.');
  return opts;
}

function findPhotos(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => IMAGE_EXT.includes(path.extname(f).toLowerCase()))
    .filter((f) => fs.existsSync(path.join(dir, `${path.basename(f, path.extname(f))}.txt`)))
    .sort();
}

function expectedText(dir: string, fileName: string): string {
  return fs.readFileSync(path.join(dir, `${path.basename(fileName, path.extname(fileName))}.txt`), 'utf8');
}

function scoreRun(dir: string, label: string, rows: { fileName: string; output: string }[], photos: string[]): RunScore {
  return {
    label,
    photos: rows
      .filter((r) => photos.includes(r.fileName))
      .map((r) => scorePhoto(r.fileName, expectedText(dir, r.fileName), r.output ?? '')),
  };
}

function rowsForMode(report: Report, mode: Mode) {
  return report.perPhoto.filter((r) => r.mode === mode && typeof r.output === 'string');
}

/** Runs scripts/eval-extract.ts once with the same tsx loader as this process. */
function runExtract(dir: string, mode: Mode, label: string): Report | null {
  const script = path.join(__dirname, 'eval-extract.ts');
  const res = spawnSync(process.execPath, [...process.execArgv, script, dir, '--mode', mode, '--label', label], {
    stdio: 'inherit',
  });
  const reportPath = path.join(dir, `eval-report-${label}.json`);
  if (!fs.existsSync(reportPath)) {
    console.error(`\n[eval] Run "${label}" produced no report (exit code ${res.status}).`);
    return null;
  }
  return JSON.parse(fs.readFileSync(reportPath, 'utf8')) as Report;
}

const pct = (n: number | null) => (n === null ? '–' : `${n.toFixed(1)}%`);
const signed = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}`;

function summaryMarkdown(args: {
  mode: Mode;
  model: string;
  current: RunsSummary;
  currentLabels: string[];
  baseline: RunsSummary | null;
  baselineInfo: Baseline | null;
  verdictLine: string;
  reasons: string[];
  photoDrops: { fileName: string; baseline: number; current: number }[];
  maxDrop: number;
}): string {
  const { current, baseline } = args;
  const out: string[] = [];
  out.push('# ClassLeaf accuracy report', '');
  out.push(`- **Result:** ${args.verdictLine}`);
  out.push(`- **Date:** ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  out.push(`- **Mode:** ${args.mode} · **Model:** ${args.model} · **Runs:** ${current.runs}`);
  if (args.baselineInfo)
    out.push(
      `- **Baseline:** ${args.baselineInfo.createdAt.slice(0, 10)} (${args.baselineInfo.mode}, ${args.baselineInfo.model}, ${args.baselineInfo.runs.length} run(s)). FAIL if overall drops more than ${args.maxDrop} points.`
    );
  out.push('');
  out.push('## Overall word accuracy', '');
  out.push('| | Baseline | Now | Change |', '|---|---|---|---|');
  out.push(
    `| Overall | ${baseline ? pct(baseline.overall) : '–'} | **${pct(current.overall)}** | ${baseline ? signed(current.overall - baseline.overall) : '–'} |`
  );
  out.push(`| Range across runs | ${baseline ? `${pct(baseline.runMin)}–${pct(baseline.runMax)}` : '–'} | ${pct(current.runMin)}–${pct(current.runMax)} | |`);
  out.push('');
  out.push('## Per photo', '');
  out.push('| Photo | Words | Baseline | Now (average) | Lowest run | Change |', '|---|---|---|---|---|---|');
  for (const p of current.photos) {
    const b = baseline?.photos.find((x) => x.fileName === p.fileName);
    const flag = b && b.mean - p.mean > 10 ? ' ⚠' : '';
    out.push(
      `| ${p.fileName} | ${p.expectedWords} | ${b ? pct(b.mean) : '–'} | ${pct(p.mean)} | ${pct(p.min)} | ${b ? signed(p.mean - b.mean) : '–'}${flag} |`
    );
  }
  out.push('');
  if (args.reasons.length || args.photoDrops.length || current.incomplete.length) {
    out.push('## Warnings', '');
    for (const r of args.reasons) out.push(`- **FAIL:** ${r}`);
    for (const d of args.photoDrops)
      out.push(`- ${d.fileName} dropped from ${pct(d.baseline)} to ${pct(d.current)}; check its output in the run reports.`);
    for (const n of current.incomplete) out.push(`- ${n} is missing from at least one run (usually a Gemini error); its average uses the runs that finished.`);
    out.push('');
  }
  out.push('## Most common error types (average per run)', '');
  out.push('| Errors | Type | Examples |', '|---|---|---|');
  for (const t of current.errorTypes.slice(0, 6))
    out.push(`| ${t.perRun.toFixed(1)} | ${t.type} | ${t.examples.join(', ').replace(/\|/g, '\\|')} |`);
  out.push('');
  out.push('## Files', '');
  for (const l of args.currentLabels) out.push(`- \`${l}\``);
  out.push('', 'Scores ignore formatting (LaTeX commands, list numbers, headings) and count every substituted, missing or extra word.');
  return out.join('\n') + '\n';
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dir = opts.dir;
  const photos = findPhotos(dir);
  if (photos.length === 0) {
    console.error(`[eval] No photo + .txt pairs found in ${dir}. Add e.g. page01.jpg with page01.txt.`);
    process.exit(1);
  }
  // An empty expected text would score every photo 0% and waste the Gemini calls.
  const empty = photos.filter((p) => tokenizeForScoring(expectedText(dir, p)).length === 0);
  if (empty.length) {
    console.error(
      `[eval] These expected-text files are empty: ${empty
        .map((p) => `${path.basename(p, path.extname(p))}.txt`)
        .join(', ')}.\n       Type what's written on each page into its .txt file, then run again.`
    );
    process.exit(1);
  }
  // `--from latest` = the reports of the most recent harness run in this folder.
  if (opts.from.length === 1 && opts.from[0] === 'latest') {
    const harness = fs.readdirSync(dir).filter((f) => /^eval-report-harness-\d{8}T\d{4}-r\d+\.json$/.test(f));
    const stamp = harness.map((f) => f.slice('eval-report-harness-'.length, -'-r1.json'.length)).sort().pop();
    if (!stamp) {
      console.error(`[eval] No harness run found in ${dir} for --from latest.`);
      process.exit(1);
    }
    opts.from = harness.filter((f) => f.includes(stamp)).sort();
    console.log(`[eval] Using the latest run: ${opts.from.join(', ')}`);
  }

  // 1. Get outputs: fresh runs, or saved reports with --from.
  const reports: { label: string; report: Report }[] = [];
  if (opts.from.length) {
    for (const f of opts.from) {
      const p = fs.existsSync(f) ? f : path.join(dir, f);
      reports.push({ label: path.basename(p), report: JSON.parse(fs.readFileSync(p, 'utf8')) });
    }
  } else {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
    const perRun = opts.mode === 'combined' ? 1 : 2;
    console.log(
      `[eval] ${photos.length} photos × ${opts.runs} run(s) in ${opts.mode} mode ≈ ${photos.length * opts.runs * perRun} Gemini requests.\n`
    );
    for (let i = 1; i <= opts.runs; i++) {
      const label = `harness-${stamp}-r${i}`;
      console.log(`\n[eval] Run ${i} of ${opts.runs} (${label})`);
      const report = runExtract(dir, opts.mode, label);
      if (report) reports.push({ label: `eval-report-${label}.json`, report });
    }
  }
  const runs = reports
    .map(({ label, report }) => scoreRun(dir, label, rowsForMode(report, opts.mode), photos))
    .filter((r) => r.photos.length > 0);
  if (runs.length === 0) {
    console.error(`[eval] No ${opts.mode}-mode results to score.`);
    process.exit(1);
  }
  const model = reports.find((r) => r.report.model)?.report.model ?? 'unknown';
  const current = summarizeRuns(runs, photos);

  // 2. Baseline.
  const baselinePath = path.join(dir, 'eval-baseline.json');
  if (opts.saveBaseline) {
    const baseline: Baseline = {
      createdAt: new Date().toISOString(),
      mode: opts.mode,
      model,
      runs: reports.map(({ label, report }) => ({
        label,
        photos: rowsForMode(report, opts.mode).map((r) => ({ fileName: r.fileName, output: r.output })),
      })),
    };
    fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2), 'utf8');
  }
  const baselineInfo: Baseline | null = fs.existsSync(baselinePath)
    ? JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    : null;
  const baseline = baselineInfo
    ? summarizeRuns(
        baselineInfo.runs.map((r) => scoreRun(dir, r.label, r.photos, photos)),
        photos
      )
    : null;

  // 3. Verdict.
  let verdictLine: string;
  let reasons: string[] = [];
  let photoDrops: { fileName: string; baseline: number; current: number }[] = [];
  let pass = true;
  if (opts.saveBaseline) {
    verdictLine = `BASELINE SAVED at ${pct(current.overall)}`;
  } else if (!baseline) {
    verdictLine = `NO BASELINE: ${pct(current.overall)}. Save it as the baseline with \`npx tsx scripts/eval.ts --dir ${dir} --from latest --save-baseline\` (no Gemini calls).`;
  } else {
    const v = compareToBaseline(current, baseline, opts.maxDrop);
    ({ reasons, photoDrops, pass } = v);
    verdictLine = `${pass ? 'PASS' : 'FAIL'}: ${pct(current.overall)} vs baseline ${pct(baseline.overall)} (${signed(v.change)} points)`;
  }

  const md = summaryMarkdown({
    mode: opts.mode,
    model,
    current,
    currentLabels: reports.map((r) => r.label),
    baseline: opts.saveBaseline ? null : baseline,
    baselineInfo: opts.saveBaseline ? null : baselineInfo,
    verdictLine,
    reasons,
    photoDrops,
    maxDrop: opts.maxDrop,
  });
  const summaryPath = path.join(dir, 'eval-summary.md');
  fs.writeFileSync(summaryPath, md, 'utf8');

  // 4. Console summary.
  console.log('\n=================================================================');
  console.log('ACCURACY HARNESS');
  console.log('=================================================================');
  console.table(
    current.photos.map((p) => {
      const b = opts.saveBaseline ? undefined : baseline?.photos.find((x) => x.fileName === p.fileName);
      return {
        Photo: p.fileName,
        Baseline: b ? pct(b.mean) : '–',
        Now: pct(p.mean),
        'Lowest run': pct(p.min),
        Change: b ? signed(p.mean - b.mean) : '–',
      };
    })
  );
  console.log('Top error types (per run):');
  for (const t of current.errorTypes.slice(0, 4)) console.log(`  ${t.perRun.toFixed(1).padStart(5)}  ${t.type}: ${t.examples.slice(0, 4).join(', ')}`);
  for (const r of reasons) console.log(`  FAIL: ${r}`);
  console.log(`\n${verdictLine}`);
  console.log(`Report: ${summaryPath}\n`);
  process.exit(pass ? 0 : 1);
}

try {
  main();
} catch (err) {
  console.error('[eval]', err instanceof Error ? err.message : err);
  process.exit(1);
}
