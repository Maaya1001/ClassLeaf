import fs from 'fs';
import path from 'path';
import { preprocessImage } from '../src/lib/pipeline/preprocess';
import { assessImageQuality } from '../src/lib/pipeline/qualityGate';
import { GroqVisionExtractor } from '../src/lib/pipeline/extract';
import { getEnv } from '../src/lib/env';

/**
 * Tokenizes text into word array for word error rate (WER) comparison
 */
function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/\[\?([^?]+)\?\]/g, '$1') // Normalize [?word?] for comparison
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

/**
 * Calculates word-level edit distance (Levenshtein on word tokens)
 */
function wordEditDistance(
  reference: string[],
  hypothesis: string[]
): {
  substitutions: number;
  insertions: number;
  deletions: number;
  distance: number;
} {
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
          dp[i - 1][j] + 1, // deletion
          dp[i][j - 1] + 1, // insertion
          dp[i - 1][j - 1] + 1 // substitution
        );
      }
    }
  }

  return {
    substitutions: 0,
    insertions: 0,
    deletions: 0,
    distance: dp[m][n],
  };
}

interface EvalResult {
  fileName: string;
  expectedWordCount: number;
  extractedWordCount: number;
  wordDistance: number;
  accuracy: number;
  flaggedCount: number;
  qualityPassed: boolean;
  blurScore: number;
  durationMs: number;
}

async function runEvaluation() {
  const targetDir = process.argv[2] || path.join(process.cwd(), 'eval-data');

  console.log('\n=================================================================');
  console.log('ClassLeaf OCR Extraction Accuracy Evaluation Script');
  console.log('=================================================================\n');
  console.log(`Target Evaluation Directory: ${targetDir}`);

  if (!fs.existsSync(targetDir)) {
    console.log(`Creating directory: ${targetDir}`);
    fs.mkdirSync(targetDir, { recursive: true });

    // Create a README explaining the structure
    const sampleReadme = `# Evaluation Dataset
Place pairs of manuscript photos and expected text files in this folder:
- photo1.jpg (or .png, .webp)
- photo1.txt (exact ground truth transcription text)

Run evaluation:
npx tsx scripts/eval-extract.ts ./eval-data
`;
    fs.writeFileSync(path.join(targetDir, 'README.md'), sampleReadme, 'utf8');

    console.log('\nNo evaluation samples found yet.');
    console.log('Created sample README.md in the folder with instructions.');
    console.log('Add your 10 handwritten test photos and matching .txt ground truth files, then run again.\n');
    return;
  }

  const files = fs.readdirSync(targetDir);
  const imageExtensions = ['.jpg', '.jpeg', '.png', '.webp', '.heic'];
  const imageFiles = files.filter((f) =>
    imageExtensions.includes(path.extname(f).toLowerCase())
  );

  if (imageFiles.length === 0) {
    console.log(`No image files found in ${targetDir}`);
    console.log('Supported formats: .jpg, .jpeg, .png, .webp, .heic');
    console.log('Ensure each image has a matching .txt ground truth file (e.g. sample1.jpg and sample1.txt).\n');
    return;
  }

  const env = getEnv();
  console.log(`Using Vision Model: ${env.groqVisionModel}`);
  console.log(`Found ${imageFiles.length} candidate manuscript images.\n`);

  const extractor = new GroqVisionExtractor();
  const results: EvalResult[] = [];

  for (const imageFileName of imageFiles) {
    const baseName = path.basename(imageFileName, path.extname(imageFileName));
    const txtFileName = `${baseName}.txt`;
    const txtFilePath = path.join(targetDir, txtFileName);

    if (!fs.existsSync(txtFilePath)) {
      console.warn(`[SKIP] Missing expected ground-truth text: ${txtFileName}`);
      continue;
    }

    const imageFilePath = path.join(targetDir, imageFileName);
    const expectedText = fs.readFileSync(txtFilePath, 'utf8').trim();
    const expectedWords = tokenizeWords(expectedText);

    console.log(`Processing: ${imageFileName} (${expectedWords.length} ground-truth words)...`);
    const startTime = Date.now();

    try {
      const rawBuffer = fs.readFileSync(imageFilePath);

      // 1. Preprocess
      const preprocessed = await preprocessImage(rawBuffer);

      // 2. Quality Gate
      const quality = await assessImageQuality(preprocessed.buffer);

      // 3. Extract
      const extraction = await extractor.extractText(preprocessed.buffer);
      const durationMs = Date.now() - startTime;

      const extractedWords = tokenizeWords(extraction.rawText);
      const { distance } = wordEditDistance(expectedWords, extractedWords);

      const wordErrorRate = expectedWords.length > 0 ? distance / expectedWords.length : 0;
      const accuracy = Math.max(0, Math.round((1 - wordErrorRate) * 1000) / 10);

      // Count flagged uncertain tokens
      let flaggedCount = 0;
      for (const line of extraction.lines) {
        flaggedCount += line.uncertainWords.length;
      }

      results.push({
        fileName: imageFileName,
        expectedWordCount: expectedWords.length,
        extractedWordCount: extractedWords.length,
        wordDistance: distance,
        accuracy,
        flaggedCount,
        qualityPassed: quality.passed,
        blurScore: quality.blurScore,
        durationMs,
      });

      console.log(`  ✓ Done in ${(durationMs / 1000).toFixed(1)}s: Accuracy = ${accuracy}%, Flagged tokens = ${flaggedCount}`);
    } catch (err) {
      console.error(`  ✗ Error evaluating ${imageFileName}:`, err instanceof Error ? err.message : err);
    }
  }

  // ---------------------------------------------------------------------------
  // Evaluation Summary Table
  // ---------------------------------------------------------------------------
  console.log('\n=================================================================');
  console.log('EVALUATION RESULTS REPORT');
  console.log('=================================================================');

  if (results.length === 0) {
    console.log('No complete image/text pairs were evaluated.');
    return;
  }

  console.table(
    results.map((r) => ({
      'Image File': r.fileName,
      'Expected Words': r.expectedWordCount,
      'Extracted Words': r.extractedWordCount,
      'Edit Distance': r.wordDistance,
      'Accuracy (%)': `${r.accuracy}%`,
      'Flagged Words': r.flaggedCount,
      'Quality Passed': r.qualityPassed ? 'YES' : 'NO',
      'Time (s)': (r.durationMs / 1000).toFixed(1),
    }))
  );

  const totalExpectedWords = results.reduce((sum, r) => sum + r.expectedWordCount, 0);
  const totalErrors = results.reduce((sum, r) => sum + r.wordDistance, 0);
  const averageAccuracy =
    results.reduce((sum, r) => sum + r.accuracy, 0) / results.length;
  const totalFlagged = results.reduce((sum, r) => sum + r.flaggedCount, 0);

  console.log('\nOverall Metrics:');
  console.log(`- Total Evaluated Samples: ${results.length}`);
  console.log(`- Total Reference Words:   ${totalExpectedWords}`);
  console.log(`- Overall Word Accuracy:   ${averageAccuracy.toFixed(2)}%`);
  console.log(`- Total Uncertain Tokens:  ${totalFlagged}`);
  console.log('=================================================================\n');

  // Save JSON report for Phase 6 metrics comparison
  const reportPath = path.join(targetDir, 'eval-report.json');
  fs.writeFileSync(
    reportPath,
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        model: env.groqVisionModel,
        results,
        metrics: {
          totalSamples: results.length,
          totalExpectedWords,
          totalErrors,
          averageAccuracy: Number(averageAccuracy.toFixed(2)),
          totalFlagged,
        },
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
