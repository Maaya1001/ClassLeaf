/**
 * Error-type breakdown for an eval-extract report.
 *
 *   npx tsx scripts/eval-errors.ts eval-data/eval-report-before.json [separate|combined]
 *
 * Aligns each photo's output with its expected .txt (same word tokens as the
 * accuracy score) and counts substitutions, missing words and extra words,
 * with the most frequent examples of each. `npm run eval` prints the same
 * breakdown for a whole harness run.
 */
import fs from 'fs';
import path from 'path';
import { scorePhoto, summarizeRuns } from './eval-score';

const reportPath = process.argv[2] ?? 'eval-data/eval-report-before.json';
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
const modeFilter = process.argv[3];
const rows: { fileName: string; mode: string; output: string; accuracy: number }[] = modeFilter
  ? report.perPhoto.filter((r: { mode: string }) => r.mode === modeFilter)
  : report.perPhoto;
const dir = path.dirname(reportPath);

const photos = rows.map((row) => {
  const base = row.fileName.replace(/\.[^.]+$/, '');
  const score = scorePhoto(row.fileName, fs.readFileSync(path.join(dir, `${base}.txt`), 'utf8'), row.output);
  console.log(
    `${row.fileName.padEnd(11)} ${score.accuracy.toFixed(1).padStart(5)}%  (old scorer ${row.accuracy}%)  substituted ${score.substituted}, missing ${score.missing}, extra ${score.extra}`
  );
  return score;
});

const total = photos.reduce((s, p) => s + p.errors, 0);
const refWords = photos.reduce((s, p) => s + p.expectedWords, 0);
console.log(`\nOverall word accuracy: ${Math.max(0, (1 - total / refWords) * 100).toFixed(1)}% (${total} errors in ${refWords} expected words)`);
console.log(`\nError types (${total} word errors):`);
for (const t of summarizeRuns([{ label: reportPath, photos }]).errorTypes)
  console.log(`  ${String(t.perRun).padStart(3)}  ${t.type}\n       ${t.examples.join(', ')}`);
