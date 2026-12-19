/**
 * Tests for the accuracy harness scoring (scripts/eval-score.ts). No Gemini calls.
 *
 * Run: npx tsx scripts/test-eval.ts
 */
import { scorePhoto, summarizeRuns, compareToBaseline, runAccuracy, type RunScore } from './eval-score';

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
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

console.log('Eval scoring');
const expected = 'The compiler reads tokens from the lexer';
{
  const s = scorePhoto('p.jpg', expected, expected);
  assert(s.errors === 0 && s.accuracy === 100 && s.expectedWords === 7, 'Identical text scores 100%');
}
{
  const s = scorePhoto('p.jpg', expected, 'The complex reads tokens from lexer and more');
  assert(s.errors === 4 && s.substituted + s.missing + s.extra === 4 && s.substituted >= 1, 'Counts substituted, missing and extra words');
  const m = scorePhoto('p.jpg', expected, 'The compiler reads tokens');
  const x = scorePhoto('p.jpg', expected, 'Overview: The compiler reads tokens from the lexer');
  assert(m.missing === 3 && m.extra === 0 && x.extra === 1 && x.missing === 0, 'Separates missing words from added words');
  assert(near(s.accuracy, (1 - 4 / 7) * 100), 'Accuracy is 1 − errors / expected words');
}
{
  const s = scorePhoto('p.jpg', '1. First $\\text{First}(A) \\rightarrow a$', '## First\n- First(A) → a');
  assert(s.errors === 0, 'Formatting (LaTeX, headings, list markers) is not counted as errors');
}
{
  const s = scorePhoto('p.jpg', 'one two', 'x y z w v u t');
  assert(s.accuracy === 0, 'Accuracy never goes below 0%');
}

console.log('\nRun summaries');
const run = (label: string, pairs: [string, string][]): RunScore => ({
  label,
  photos: pairs.map(([name, out]) => scorePhoto(name, expected, out)),
});
const perfect = run('a', [
  ['p1.jpg', expected],
  ['p2.jpg', expected],
]);
const oneBad = run('b', [
  ['p1.jpg', expected],
  ['p2.jpg', 'The complex reads tokens from the lexer'],
]);
{
  const s = summarizeRuns([perfect, oneBad], ['p1.jpg', 'p2.jpg']);
  assert(near(s.overall, (1 - 0.5 / 14) * 100), 'Overall pools words, averaging each photo over runs');
  assert(s.runMin !== null && near(s.runMin, runAccuracy(oneBad)) && s.runMax === 100, 'Reports the lowest and highest run');
  const p2 = s.photos.find((p) => p.fileName === 'p2.jpg')!;
  assert(near(p2.min, (1 - 1 / 7) * 100) && p2.max === 100, 'Per-photo min and max across runs');
  assert(s.errorTypes[0]?.perRun === 0.5 && s.errorTypes[0].examples[0] === 'compiler → complex', 'Error types are averaged per run with examples');
}
{
  const partial = run('c', [['p1.jpg', expected]]);
  const s = summarizeRuns([perfect, partial], ['p1.jpg', 'p2.jpg']);
  assert(s.incomplete.includes('p2.jpg') && s.photos.find((p) => p.fileName === 'p2.jpg')?.runs === 1, 'A photo missing from a run is flagged and averaged over the runs it finished');
  assert(s.runMin === 100 && s.runMax === 100, 'Run range only uses complete runs');
}

console.log('\nBaseline comparison');
const base = summarizeRuns([perfect], ['p1.jpg', 'p2.jpg']);
{
  const v = compareToBaseline(summarizeRuns([oneBad], ['p1.jpg', 'p2.jpg']), base, 2);
  assert(!v.pass && v.reasons[0].includes('below the baseline'), 'FAIL when overall drops more than the allowed points');
  assert(v.photoDrops.length === 1 && v.photoDrops[0].fileName === 'p2.jpg', 'Lists photos that dropped more than 10 points');
}
{
  const v = compareToBaseline(summarizeRuns([oneBad], ['p1.jpg', 'p2.jpg']), base, 10);
  assert(v.pass && v.reasons.length === 0, 'PASS when the drop is within the allowed margin');
}
{
  const v = compareToBaseline(summarizeRuns([run('d', [['p1.jpg', expected]])], ['p1.jpg', 'p2.jpg']), base, 2);
  assert(!v.pass && v.reasons.some((r) => r.includes('p2.jpg could not be evaluated')), 'FAIL when a photo could not be evaluated at all');
}
{
  const v = compareToBaseline(summarizeRuns([oneBad], ['p1.jpg', 'p2.jpg']), summarizeRuns([oneBad], ['p1.jpg', 'p2.jpg']), 0);
  assert(v.pass && v.change === 0, 'Same result as the baseline passes even with a 0-point margin');
}

console.log(`\nEval Test Results: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
