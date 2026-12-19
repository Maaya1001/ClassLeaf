import fs from 'fs';
import path from 'path';
import { preprocessImage } from '../src/lib/pipeline/preprocess';
import { assessImageQuality } from '../src/lib/pipeline/qualityGate';
import { extractText, type ExtractedLine } from '../src/lib/pipeline/extract';
import { cleanAndStructure } from '../src/lib/pipeline/clean';
import { extractAndCleanPage } from '../src/lib/pipeline/combined';
import {
  verifyAndFlag,
  levenshteinDistance,
  type NoteFlag,
} from '../src/lib/pipeline/verify';
import { createGeminiClient, type GeminiClient } from '../src/lib/pipeline/gemini';
import {
  createJobCallPacer,
  executeWithRetryAndFallback,
} from '../src/lib/pipeline/orchestrator';
import { getEnv } from '../src/lib/env';
import { loadEnvConfig } from '@next/env';
import { tokenizeForScoring } from './eval-text';

/**
 * Loads .env / .env.local (same precedence as `next dev`) when GEMINI_API_KEY is
 * not already exported, so `npx tsx scripts/eval-extract.ts ./eval-data --mode both`
 * works out of the box. Existing process.env values are never overridden.
 */
export function ensureEvalEnvLoaded(projectDir: string = process.cwd()): void {
  if (process.env.GEMINI_API_KEY) return;
  loadEnvConfig(projectDir, true, { info: () => {}, error: console.error });
}

/**
 * Runs one Gemini stage with the same retry/backoff + one-time fallback model policy
 * as the production pipeline, so transient 429/503 responses don't drop samples.
 */
function withEvalRetry<T>(
  label: string,
  fallbackModel: string,
  run: (model?: string) => Promise<T>
): Promise<T> {
  return executeWithRetryAndFallback(
    (modelOverride) => run(modelOverride),
    45000,
    label,
    fallbackModel,
    (nextAttempt, _delayMs, reason) => {
      console.log(`    ↻ ${label} attempt ${nextAttempt}: ${reason}`);
    },
    (model) => {
      console.log(`    ↻ ${label}: trying fallback model ${model}`);
    }
  );
}

type EvalMode = 'separate' | 'combined' | 'both';

function parseCliArgs(argv: string[]): { targetDir: string; mode: EvalMode; label: string } {
  let targetDir = path.join(process.cwd(), 'eval-data');
  let mode: EvalMode = 'separate';
  let label = '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode' && argv[i + 1]) {
      const m = argv[i + 1].toLowerCase();
      if (m === 'separate' || m === 'combined' || m === 'both') {
        mode = m;
      } else {
        throw new Error(`Invalid --mode "${argv[i + 1]}". Use separate, combined, or both.`);
      }
      i++;
    } else if (arg.startsWith('--mode=')) {
      const m = arg.split('=')[1].toLowerCase();
      if (m === 'separate' || m === 'combined' || m === 'both') {
        mode = m;
      } else {
        throw new Error(`Invalid --mode "${m}". Use separate, combined, or both.`);
      }
    } else if (arg === '--label' && argv[i + 1]) {
      label = argv[i + 1].replace(/[^a-z0-9_-]/gi, '');
      i++;
    } else if (!arg.startsWith('-')) {
      targetDir = path.resolve(arg);
    }
  }

  return { targetDir, mode, label };
}

/**
 * Tokenizes text into word array for word error rate (WER) comparison.
 */
function tokenizeWords(text: string): string[] {
  // Markdown/LaTeX formatting is stripped first so only the words are scored.
  return tokenizeForScoring(text);
}

/**
 * Calculates word-level edit distance (Levenshtein on word tokens).
 */
function wordEditDistance(reference: string[], hypothesis: string[]): number {
  const m = reference.length;
  const n = hypothesis.length;

  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array(n + 1).fill(0)
  );

  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (reference[i - 1] === hypothesis[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1];
      } else {
        dp[i][j] = Math.min(
          dp[i - 1][j] + 1,
          dp[i][j - 1] + 1,
          dp[i - 1][j - 1] + 1
        );
      }
    }
  }

  return dp[m][n];
}

/**
 * Counts words/numbers changed beyond a 1-character typo between rawLines and
 * finalMarkdown that were NOT flagged in `flags` (silent changes).
 */
export function countSilentChangesBeyondSpelling(
  rawLines: ExtractedLine[],
  finalMarkdown: string,
  flags: NoteFlag[]
): number {
  const normalizeToken = (t: string) => t.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();

  const rawTokens = rawLines
    .flatMap((l) => l.text.split(/\s+/))
    .map(normalizeToken)
    .filter((t) => t.length > 0);
  const rawTokenSet = new Set(rawTokens);

  const cleanTokens = finalMarkdown
    .split(/\s+/)
    .map(normalizeToken)
    .filter((t) => t.length > 0);
  const cleanTokenSet = new Set(cleanTokens);

  const flaggedSet = new Set<string>();
  for (const f of flags) {
    const fw = normalizeToken(f.word);
    if (fw) flaggedSet.add(fw);
    if (f.originalWord) {
      const ow = normalizeToken(f.originalWord);
      if (ow) flaggedSet.add(ow);
    }
  }

  let silentChanges = 0;
  const seenSilent = new Set<string>();

  for (const cw of cleanTokens) {
    const hasDigit = /\d/.test(cw);
    if (!hasDigit && cw.length <= 2) continue;
    if (rawTokenSet.has(cw) || flaggedSet.has(cw) || seenSilent.has(cw)) continue;

    if (hasDigit) {
      seenSilent.add(cw);
      silentChanges++;
      continue;
    }

    let minDist = Infinity;
    for (const rw of rawTokenSet) {
      const dist = levenshteinDistance(cw, rw);
      if (dist < minDist) {
        minDist = dist;
        if (minDist <= 1) break;
      }
    }

    if (minDist >= 2) {
      seenSilent.add(cw);
      silentChanges++;
    }
  }

  // Also check numeric tokens in raw_lines dropped or altered in finalMarkdown without a flag
  for (const rw of rawTokenSet) {
    if (/\d/.test(rw) && !cleanTokenSet.has(rw) && !flaggedSet.has(rw) && !seenSilent.has(`num:${rw}`)) {
      seenSilent.add(`num:${rw}`);
      silentChanges++;
    }
  }

  return silentChanges;
}

interface ModePhotoMetrics {
  fileName: string;
  mode: 'separate' | 'combined';
  expectedWordCount: number;
  outputWordCount: number;
  wordDistance: number;
  accuracy: number;
  flaggedWords: number;
  silentChanges: number;
  requestsUsed: number;
  qualityPassed: boolean;
  blurScore: number;
  durationMs: number;
  /** Final cleaned markdown, saved so error types can be analysed afterwards. */
  output: string;
  /** Raw transcription before cleanup, to tell reading errors from editing errors. */
  raw: string;
}

function createMeteredClient(
  baseClient: GeminiClient,
  pacer: ReturnType<typeof createJobCallPacer>
): { client: GeminiClient; getCount: () => number; resetCount: () => void } {
  let requests = 0;
  return {
    client: {
      models: {
        generateContent: async (params) => {
          await pacer.waitForSlot();
          requests++;
          return await baseClient.models.generateContent(params);
        },
      },
    },
    getCount: () => requests,
    resetCount: () => {
      requests = 0;
    },
  };
}

function printMissingInstructions(targetDir: string) {
  console.log('\nNo evaluation photo/text pairs found in:', targetDir);
  console.log('To run the evaluation and separate-vs-combined comparison, place matching pairs inside that folder:');
  console.log('  - page1.jpg (supported: .jpg, .jpeg, .png, .webp, .heic)');
  console.log('  - page1.txt (exact ground-truth transcription of page1.jpg)');
  console.log('\nExample:');
  console.log('  npx tsx scripts/eval-extract.ts ./eval-data --mode both\n');
}

function summarizeMode(mode: 'separate' | 'combined', rows: ModePhotoMetrics[]) {
  const count = rows.length;
  const totalWords = rows.reduce((s, r) => s + r.expectedWordCount, 0);
  const totalDistance = rows.reduce((s, r) => s + r.wordDistance, 0);
  const overallAccuracy = totalWords > 0 ? Math.max(0, (1 - totalDistance / totalWords) * 100) : 0;
  const avgAccuracy = count > 0 ? rows.reduce((s, r) => s + r.accuracy, 0) / count : 0;
  const totalFlagged = rows.reduce((s, r) => s + r.flaggedWords, 0);
  const totalSilentChanges = rows.reduce((s, r) => s + r.silentChanges, 0);
  const totalRequests = rows.reduce((s, r) => s + r.requestsUsed, 0);
  const totalTimeMs = rows.reduce((s, r) => s + r.durationMs, 0);

  return {
    mode,
    samples: count,
    averageAccuracyPct: Number(avgAccuracy.toFixed(2)),
    /** All words pooled: 1 - (total word edits / total expected words). */
    overallWordAccuracyPct: Number(overallAccuracy.toFixed(2)),
    totalExpectedWords: totalWords,
    totalFlaggedWords: totalFlagged,
    totalSilentChanges,
    totalRequests,
    totalTimeSeconds: Number((totalTimeMs / 1000).toFixed(2)),
  };
}

async function runEvaluation() {
  ensureEvalEnvLoaded();
  const { targetDir, mode, label } = parseCliArgs(process.argv.slice(2));

  console.log('\n=================================================================');
  console.log('ClassLeaf OCR Extraction & Mode Comparison Script');
  console.log('=================================================================\n');
  console.log(`Target Evaluation Directory: ${targetDir}`);
  console.log(`Evaluation Mode:             ${mode}`);

  if (!fs.existsSync(targetDir)) {
    printMissingInstructions(targetDir);
    return;
  }

  const files = fs.readdirSync(targetDir);
  const imageExtensions = ['.jpg', '.jpeg', '.png', '.webp', '.heic'];
  const imageFiles = files.filter((f) =>
    imageExtensions.includes(path.extname(f).toLowerCase())
  );

  const pairs = imageFiles
    .map((img) => {
      const base = path.basename(img, path.extname(img));
      const txt = `${base}.txt`;
      return {
        imageFileName: img,
        txtFileName: txt,
        txtFilePath: path.join(targetDir, txt),
      };
    })
    .filter((p) => {
      if (!fs.existsSync(p.txtFilePath)) {
        console.warn(`[SKIP] Missing expected ground-truth text: ${p.txtFileName}`);
        return false;
      }
      return true;
    });

  if (pairs.length === 0) {
    printMissingInstructions(targetDir);
    return;
  }

  const env = getEnv();
  if (!env.geminiApiKey) {
    console.error('Error: GEMINI_API_KEY is not configured in the environment.');
    process.exit(1);
  }

  console.log(`Using Gemini Vision Model:   ${env.geminiVisionModel}`);
  console.log(`Pacing Min Interval (ms):    ${env.geminiMinIntervalMs}`);
  console.log(`Found ${pairs.length} complete image/text evaluation pairs.\n`);

  const baseClient = createGeminiClient(env.geminiApiKey);
  const pacer = createJobCallPacer(env.geminiMinIntervalMs);
  const metered = createMeteredClient(baseClient, pacer);

  const modesToRun: Array<'separate' | 'combined'> =
    mode === 'both' ? ['separate', 'combined'] : [mode];

  const allResults: ModePhotoMetrics[] = [];

  for (const pair of pairs) {
    const imageFilePath = path.join(targetDir, pair.imageFileName);
    const expectedText = fs.readFileSync(pair.txtFilePath, 'utf8').trim();
    const expectedWords = tokenizeWords(expectedText);

    const rawBuffer = fs.readFileSync(imageFilePath);
    const preprocessed = await preprocessImage(rawBuffer);
    const quality = await assessImageQuality(preprocessed.buffer);

    for (const activeMode of modesToRun) {
      console.log(`Evaluating ${pair.imageFileName} [${activeMode}] (${expectedWords.length} ground-truth words)...`);
      metered.resetCount();
      const startTime = Date.now();

      try {
        let rawLines: ExtractedLine[] = [];
        let finalMarkdown = '';

        if (activeMode === 'separate') {
          const extraction = await withEvalRetry(
            `${pair.imageFileName} extract`,
            env.geminiFallbackModel,
            (model) =>
              extractText(preprocessed.buffer, 'image/jpeg', {
                client: metered.client,
                model: model ?? env.geminiVisionModel,
              })
          );
          const cleaned = await withEvalRetry(
            `${pair.imageFileName} clean`,
            env.geminiFallbackModel,
            (model) =>
              cleanAndStructure(extraction.lines, {
                client: metered.client,
                model: model ?? env.geminiVisionModel,
              })
          );
          rawLines = extraction.lines;
          finalMarkdown = cleaned.markdown;
        } else {
          const combined = await withEvalRetry(
            `${pair.imageFileName} combined`,
            env.geminiFallbackModel,
            (model) =>
              extractAndCleanPage(preprocessed.buffer, 'image/jpeg', {
                client: metered.client,
                model: model ?? env.geminiVisionModel,
              })
          );
          rawLines = combined.raw_lines;
          finalMarkdown = combined.cleaned_markdown;
        }

        const verification = verifyAndFlag(rawLines, finalMarkdown);
        const durationMs = Date.now() - startTime;
        const outputWords = tokenizeWords(finalMarkdown);
        const distance = wordEditDistance(expectedWords, outputWords);
        const wer = expectedWords.length > 0 ? distance / expectedWords.length : 0;
        const accuracy = Math.max(0, Math.round((1 - wer) * 1000) / 10);
        const silentChanges = countSilentChangesBeyondSpelling(
          rawLines,
          finalMarkdown,
          verification.flags
        );
        const requestsUsed = metered.getCount();

        allResults.push({
          fileName: pair.imageFileName,
          mode: activeMode,
          expectedWordCount: expectedWords.length,
          outputWordCount: outputWords.length,
          wordDistance: distance,
          accuracy,
          flaggedWords: verification.flaggedCount,
          silentChanges,
          requestsUsed,
          qualityPassed: quality.passed,
          blurScore: quality.blurScore,
          durationMs,
          output: finalMarkdown,
          raw: rawLines.map((l) => l.text).join('\n'),
        });

        console.log(
          `  ✓ [${activeMode}] Accuracy=${accuracy}%, Flagged=${verification.flaggedCount}, SilentChanges=${silentChanges}, Requests=${requestsUsed}, Time=${(durationMs / 1000).toFixed(1)}s`
        );
      } catch (err) {
        console.error(
          `  ✗ Error evaluating ${pair.imageFileName} [${activeMode}]:`,
          err instanceof Error ? err.message : err
        );
      }
    }
  }

  console.log('\n=================================================================');
  console.log('PER-PHOTO RESULTS');
  console.log('=================================================================');

  if (allResults.length === 0) {
    console.log('No evaluations completed.');
    return;
  }

  console.table(
    allResults.map((r) => ({
      Photo: r.fileName,
      Mode: r.mode,
      'Accuracy (%)': `${r.accuracy}%`,
      Flagged: r.flaggedWords,
      'Silent Changes': r.silentChanges,
      Requests: r.requestsUsed,
      'Time (s)': (r.durationMs / 1000).toFixed(1),
    }))
  );

  const separateRows = allResults.filter((r) => r.mode === 'separate');
  const combinedRows = allResults.filter((r) => r.mode === 'combined');
  const summaryRows = [
    ...(separateRows.length > 0 ? [summarizeMode('separate', separateRows)] : []),
    ...(combinedRows.length > 0 ? [summarizeMode('combined', combinedRows)] : []),
  ];

  console.log('\n=================================================================');
  console.log('OVERALL COMPARISON SUMMARY');
  console.log('=================================================================');
  console.table(
    summaryRows.map((s) => ({
      Mode: s.mode,
      Samples: s.samples,
      'Avg Accuracy (%)': `${s.averageAccuracyPct}%`,
      'Overall Word Accuracy (%)': `${s.overallWordAccuracyPct}%`,
      'Flagged Words': s.totalFlaggedWords,
      'Silent Changes': s.totalSilentChanges,
      'Gemini Requests': s.totalRequests,
      'Total Time (s)': s.totalTimeSeconds,
    }))
  );

  const reportPath = path.join(targetDir, label ? `eval-report-${label}.json` : 'eval-report.json');
  fs.writeFileSync(
    reportPath,
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        model: env.geminiVisionModel,
        evaluationMode: mode,
        perPhoto: allResults,
        summary: summaryRows,
      },
      null,
      2
    ),
    'utf8'
  );
  console.log(`Detailed report saved to: ${reportPath}\n`);
}

runEvaluation().catch((err) => {
  console.error('Fatal evaluation script error:', err);
  process.exit(1);
});
