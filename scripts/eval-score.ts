/**
 * Shared scoring for the accuracy harness (scripts/eval.ts) and the error
 * breakdown (scripts/eval-errors.ts).
 *
 * A photo's score is word accuracy = 1 − (word errors / expected words), where
 * errors are the substituted, missing and extra words after both texts go
 * through tokenizeForScoring (formatting stripped, words kept).
 */
import { tokenizeForScoring } from './eval-text';

export type Op = { kind: 'sub' | 'del' | 'ins'; ref?: string; hyp?: string };

/** Word-level alignment (Levenshtein) returning only the error operations. */
export function align(ref: string[], hyp: string[]): Op[] {
  const m = ref.length;
  const n = hyp.length;
  const d = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      d[i][j] =
        ref[i - 1] === hyp[j - 1] ? d[i - 1][j - 1] : 1 + Math.min(d[i - 1][j - 1], d[i - 1][j], d[i][j - 1]);
  const ops: Op[] = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && ref[i - 1] === hyp[j - 1]) {
      i--;
      j--;
    } else if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + 1) {
      ops.push({ kind: 'sub', ref: ref[i - 1], hyp: hyp[j - 1] });
      i--;
      j--;
    } else if (i > 0 && d[i][j] === d[i - 1][j] + 1) {
      ops.push({ kind: 'del', ref: ref[i - 1] });
      i--;
    } else {
      ops.push({ kind: 'ins', hyp: hyp[j - 1] });
      j--;
    }
  }
  return ops.reverse();
}

export function lev(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** Rough bucket for a single word error, to spot patterns. */
export function classify(op: Op): string {
  const w = op.ref ?? op.hyp ?? '';
  if (op.kind === 'ins' && /^(e|g|epsilon|text|rightarrow|mid|to|cup|cpp|c)$/.test(w))
    return 'extra markup or symbol word (e.g. ε read as "e", LaTeX words)';
  if (op.kind === 'sub' && op.ref && op.hyp) {
    const a = op.ref;
    const b = op.hyp;
    if (/\d/.test(a) || /\d/.test(b)) return 'number or code token changed';
    if (lev(a, b) <= 2 && Math.min(a.length, b.length) >= 3) return 'near-miss spelling (1–2 letters)';
    return 'different word';
  }
  if (op.kind === 'del') return w.length <= 2 ? 'short word / symbol dropped' : 'word dropped';
  return w.length <= 2 ? 'short word / symbol added' : 'word added (heading, explanation or bleed-through)';
}

export function describeOp(op: Op): string {
  return op.kind === 'sub' ? `${op.ref} → ${op.hyp}` : op.kind === 'del' ? `−${op.ref}` : `+${op.hyp}`;
}

export interface PhotoScore {
  fileName: string;
  expectedWords: number;
  errors: number;
  /** 0–100, floored at 0. */
  accuracy: number;
  substituted: number;
  missing: number;
  extra: number;
  ops: Op[];
}

export function scorePhoto(fileName: string, expectedText: string, outputText: string): PhotoScore {
  const ref = tokenizeForScoring(expectedText);
  const ops = align(ref, tokenizeForScoring(outputText));
  const count = (k: Op['kind']) => ops.filter((o) => o.kind === k).length;
  return {
    fileName,
    expectedWords: ref.length,
    errors: ops.length,
    accuracy: ref.length ? Math.max(0, (1 - ops.length / ref.length) * 100) : 0,
    substituted: count('sub'),
    missing: count('del'),
    extra: count('ins'),
    ops,
  };
}

/** One pass over the photos (one eval-extract report). */
export interface RunScore {
  label: string;
  photos: PhotoScore[];
}

/** Pooled accuracy of one run: all words of all its photos together. */
export function runAccuracy(run: RunScore): number {
  const words = run.photos.reduce((s, p) => s + p.expectedWords, 0);
  const errors = run.photos.reduce((s, p) => s + Math.min(p.errors, p.expectedWords), 0);
  return words ? (1 - errors / words) * 100 : 0;
}

export interface PhotoSummary {
  fileName: string;
  runs: number;
  mean: number;
  min: number;
  max: number;
  expectedWords: number;
  meanErrors: number;
}

export interface RunsSummary {
  runs: number;
  /** Pooled over photos, using each photo's mean errors across the runs it completed. */
  overall: number;
  /** Lowest and highest pooled accuracy among runs that completed every photo. */
  runMin: number | null;
  runMax: number | null;
  photos: PhotoSummary[];
  /** Photo names that are missing from at least one run (e.g. a Gemini error). */
  incomplete: string[];
  errorTypes: { type: string; perRun: number; examples: string[] }[];
}

export function summarizeRuns(runs: RunScore[], allPhotos?: string[]): RunsSummary {
  const names = allPhotos ?? [...new Set(runs.flatMap((r) => r.photos.map((p) => p.fileName)))].sort();
  const photos: PhotoSummary[] = [];
  const incomplete: string[] = [];
  for (const name of names) {
    const scores = runs.map((r) => r.photos.find((p) => p.fileName === name)).filter((p): p is PhotoScore => !!p);
    if (scores.length < runs.length) incomplete.push(name);
    if (scores.length === 0) continue;
    const acc = scores.map((s) => s.accuracy);
    photos.push({
      fileName: name,
      runs: scores.length,
      mean: acc.reduce((a, b) => a + b, 0) / acc.length,
      min: Math.min(...acc),
      max: Math.max(...acc),
      expectedWords: scores[0].expectedWords,
      meanErrors: scores.reduce((s, p) => s + Math.min(p.errors, p.expectedWords), 0) / scores.length,
    });
  }
  const words = photos.reduce((s, p) => s + p.expectedWords, 0);
  const errors = photos.reduce((s, p) => s + p.meanErrors, 0);
  const complete = runs.filter((r) => names.every((n) => r.photos.some((p) => p.fileName === n)));
  const runAcc = complete.map(runAccuracy);

  const buckets = new Map<string, { n: number; ex: Map<string, number> }>();
  for (const run of runs)
    for (const p of run.photos)
      for (const op of p.ops) {
        const t = classify(op);
        const b = buckets.get(t) ?? { n: 0, ex: new Map() };
        b.n++;
        const e = describeOp(op);
        b.ex.set(e, (b.ex.get(e) ?? 0) + 1);
        buckets.set(t, b);
      }
  const errorTypes = [...buckets]
    .sort((a, b) => b[1].n - a[1].n)
    .map(([type, b]) => ({
      type,
      perRun: runs.length ? b.n / runs.length : 0,
      examples: [...b.ex]
        .sort((x, y) => y[1] - x[1])
        .slice(0, 6)
        .map(([e, k]) => (k > 1 ? `${e} ×${k}` : e)),
    }));

  return {
    runs: runs.length,
    overall: words ? (1 - errors / words) * 100 : 0,
    runMin: runAcc.length ? Math.min(...runAcc) : null,
    runMax: runAcc.length ? Math.max(...runAcc) : null,
    photos,
    incomplete,
    errorTypes,
  };
}

export interface Verdict {
  pass: boolean;
  change: number;
  reasons: string[];
  /** Photos that dropped by more than the per-photo warning margin. */
  photoDrops: { fileName: string; baseline: number; current: number }[];
}

/**
 * PASS unless overall accuracy fell more than `maxDrop` points below the
 * baseline, or a photo could not be evaluated in any run.
 */
export function compareToBaseline(
  current: RunsSummary,
  baseline: RunsSummary,
  maxDrop = 2,
  photoWarnDrop = 10
): Verdict {
  const reasons: string[] = [];
  const change = current.overall - baseline.overall;
  if (change < -maxDrop)
    reasons.push(
      `overall accuracy ${current.overall.toFixed(1)}% is ${(-change).toFixed(1)} points below the baseline ${baseline.overall.toFixed(1)}% (allowed drop: ${maxDrop})`
    );
  const evaluated = new Set(current.photos.map((p) => p.fileName));
  for (const p of baseline.photos)
    if (!evaluated.has(p.fileName)) reasons.push(`${p.fileName} could not be evaluated in any run`);
  const photoDrops = current.photos.flatMap((p) => {
    const b = baseline.photos.find((x) => x.fileName === p.fileName);
    return b && b.mean - p.mean > photoWarnDrop ? [{ fileName: p.fileName, baseline: b.mean, current: p.mean }] : [];
  });
  return { pass: reasons.length === 0, change, reasons, photoDrops };
}
