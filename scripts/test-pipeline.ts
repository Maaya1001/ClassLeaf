import sharp from 'sharp';
import { preprocessImage } from '../src/lib/pipeline/preprocess';
import {
  assessImageQuality,
  QUALITY_THRESHOLDS,
} from '../src/lib/pipeline/qualityGate';
import {
  extractedLineSchema,
  extractionResponseSchema,
  normalizeUncertainTokens,
} from '../src/lib/pipeline/extract';
import { verifyAndFlag, levenshteinDistance } from '../src/lib/pipeline/verify';
import {
  EXTRACTION_SYSTEM_PROMPT,
  CLEANUP_SYSTEM_PROMPT,
} from '../src/lib/pipeline/prompts';
import {
  extractRateLimitDelayMs,
  retryWithBackoff,
} from '../src/lib/pipeline/orchestrator';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✓ ${message}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${message}`);
    failed++;
  }
}

async function runPipelineUnitTests() {
  console.log('\n======================================================');
  console.log('--- Running Phase 3 AI Pipeline Unit Tests ---');
  console.log('======================================================\n');

  // ---------------------------------------------------------------------------
  // 1. Preprocess Stage Tests
  // ---------------------------------------------------------------------------
  console.log('1. Testing Preprocess (Auto-rotate, Resize, Contrast Boost):');

  // Create an oversized 3200x2400 fixture image
  const oversizedFixture = await sharp({
    create: {
      width: 3200,
      height: 2400,
      channels: 3,
      background: { r: 245, g: 240, b: 230 },
    },
  })
    .png()
    .toBuffer();

  const preprocessed = await preprocessImage(oversizedFixture, {
    maxWidth: 2048,
    maxHeight: 2048,
  });

  assert(preprocessed.width <= 2048, `Preprocess resizes width <= 2048 (got ${preprocessed.width})`);
  assert(preprocessed.height <= 2048, `Preprocess resizes height <= 2048 (got ${preprocessed.height})`);
  assert(preprocessed.format === 'jpeg', 'Preprocess outputs standardized JPEG format');
  assert(preprocessed.buffer.length > 0, 'Preprocess produces non-empty buffer');

  // ---------------------------------------------------------------------------
  // 2. Quality Gate Stage Tests
  // ---------------------------------------------------------------------------
  console.log('\n2. Testing Quality Gate (Blur & Brightness Checks):');

  // 2. Quality Gate Thresholds
  assert(QUALITY_THRESHOLDS.MIN_BLUR_SCORE === 20, 'QUALITY_THRESHOLDS.MIN_BLUR_SCORE is 20');

  // 2a. Sharp fixture with high-contrast text lines
  const sharpSvg = `
    <svg width="600" height="400">
      <rect width="100%" height="100%" fill="#FFFFFF"/>
      <line x1="50" y1="50" x2="550" y2="50" stroke="#000000" stroke-width="4"/>
      <line x1="50" y1="100" x2="550" y2="100" stroke="#000000" stroke-width="4"/>
      <line x1="50" y1="150" x2="550" y2="150" stroke="#000000" stroke-width="4"/>
      <line x1="50" y1="200" x2="550" y2="200" stroke="#000000" stroke-width="4"/>
      <line x1="50" y1="250" x2="550" y2="250" stroke="#000000" stroke-width="4"/>
      <line x1="50" y1="300" x2="550" y2="300" stroke="#000000" stroke-width="4"/>
      <line x1="50" y1="350" x2="550" y2="350" stroke="#000000" stroke-width="4"/>
      <circle cx="300" cy="200" r="80" stroke="#000000" stroke-width="6" fill="none"/>
    </svg>
  `;
  const sharpImage = await sharp(Buffer.from(sharpSvg)).png().toBuffer();
  const sharpResult = await assessImageQuality(sharpImage);
  assert(sharpResult.passed === true, `Sharp image passes quality gate (score: ${sharpResult.blurScore})`);
  assert(sharpResult.qualityStatus === 'passed', 'Sharp image status is "passed"');

  // 2b. Blurry fixture (flat / blurred)
  const blurryImage = await sharp(sharpImage).blur(25).png().toBuffer();
  const blurryResult = await assessImageQuality(blurryImage, { minBlurScore: 65 });
  assert(blurryResult.passed === false, `Blurry image fails quality gate (score: ${blurryResult.blurScore} < threshold)`);
  assert(blurryResult.reason === 'image_too_blurry', 'Fails with reason "image_too_blurry"');
  assert(
    Boolean(blurryResult.friendlyMessage?.includes('blurry')),
    'Returns student-friendly retake advice'
  );

  // 2c. Dark fixture (underexposed)
  const darkImage = await sharp({
    create: {
      width: 400,
      height: 400,
      channels: 3,
      background: { r: 15, g: 15, b: 15 },
    },
  })
    .png()
    .toBuffer();
  const darkResult = await assessImageQuality(darkImage);
  assert(darkResult.passed === false, `Dark image fails quality gate (brightness: ${darkResult.brightness})`);
  assert(darkResult.reason === 'image_too_dark', 'Fails with reason "image_too_dark"');

  // 2d. Overexposed fixture (washed out glare)
  const glareImage = await sharp({
    create: {
      width: 400,
      height: 400,
      channels: 3,
      background: { r: 254, g: 254, b: 254 },
    },
  })
    .png()
    .toBuffer();
  const glareResult = await assessImageQuality(glareImage);
  assert(glareResult.passed === false, `Overexposed image fails quality gate (brightness: ${glareResult.brightness})`);
  assert(glareResult.reason === 'image_too_bright', 'Fails with reason "image_too_bright"');

  // ---------------------------------------------------------------------------
  // 3. Extract Schema Validation Tests
  // ---------------------------------------------------------------------------
  console.log('\n3. Testing Extract Zod Schemas & Token Normalization:');

  const validLine = {
    text: 'A functional dependency [?alpha?] uniquely determines beta',
    uncertainWords: ['alpha'],
  };
  const validParsed = extractedLineSchema.safeParse(validLine);
  assert(validParsed.success, 'Valid extracted line conforms to schema');

  const lineWithMissingUncertainArray = {
    text: 'Normal line without uncertain words',
  };
  const lineParsed = extractedLineSchema.safeParse(lineWithMissingUncertainArray);
  assert(lineParsed.success && Array.isArray(lineParsed.data.uncertainWords), 'UncertainWords defaults to empty array');

  const normalized = normalizeUncertainTokens({
    text: 'Calculate the [?capacitance?] of the [?dielectric?]',
    uncertainWords: [],
  });
  assert(
    normalized.uncertainWords.includes('capacitance') &&
      normalized.uncertainWords.includes('dielectric'),
    'normalizeUncertainTokens extracts inline [?word?] into uncertainWords array'
  );

  const mockExtractionPayload = {
    lines: [
      { text: 'Lecture 1: Database Normalization', uncertainWords: [] },
      { text: 'Second Normal Form (2NF) prevents [?partial?] key dependencies', uncertainWords: ['partial'] },
    ],
  };
  const fullExtractValidation = extractionResponseSchema.safeParse(mockExtractionPayload);
  assert(fullExtractValidation.success, 'Full vision model response matches extractionResponseSchema');

  const invalidExtractPayload = {
    lines: 'not-an-array',
  };
  assert(!extractionResponseSchema.safeParse(invalidExtractPayload).success, 'Rejects invalid non-array lines');

  // ---------------------------------------------------------------------------
  // 4. Verify and Flag Stage Tests
  // ---------------------------------------------------------------------------
  console.log('\n4. Testing Verify & Flag (Uncertain Tokens & Model Alterations):');

  assert(levenshteinDistance('kitten', 'sitting') === 3, 'Levenshtein distance calculation matches expected');
  assert(levenshteinDistance('speling', 'spelling') === 1, 'Minor spelling typo has Levenshtein distance 1');

  const extractedLinesFixture = [
    { text: 'Introduction to [?Relational?] Algebra', uncertainWords: ['Relational'] },
    { text: 'The selection operator sigma chooses [?tuples?] matching predicate', uncertainWords: ['tuples'] },
    { text: 'Natural join combines tables with common attribute names', uncertainWords: [] },
  ];

  const cleanedMarkdownFixture = `# Introduction to [?Relational?] Algebra

The selection operator $\\sigma$ chooses [?tuples?] matching predicate.

Natural join merges tables with common attribute names.`;

  const verification = verifyAndFlag(extractedLinesFixture, cleanedMarkdownFixture);

  assert(verification.flaggedCount >= 2, `Flags at least 2 uncertain words (found ${verification.flaggedCount})`);
  const flaggedWords = verification.flags.map((f) => f.word);
  assert(flaggedWords.includes('Relational'), 'Flagged [?Relational?] as uncertain_extraction');
  assert(flaggedWords.includes('tuples'), 'Flagged [?tuples?] as uncertain_extraction');
  assert(
    verification.finalContent.includes('[?Relational?]') &&
      verification.finalContent.includes('[?tuples?]'),
    'Preserves [?word?] markers intact in final content'
  );

  // Test detecting drastic word substitution
  const extractedWithWord = [{ text: 'The experiment proved the hypothesis', uncertainWords: [] }];
  const cleanedWithAlteredWord = 'The experiment tested the hypothesis';
  const altVerification = verifyAndFlag(extractedWithWord, cleanedWithAlteredWord);
  assert(
    altVerification.flags.some((f) => f.reason === 'model_altered'),
    'Detects word alteration beyond minor spelling correction'
  );

  // ---------------------------------------------------------------------------
  // 5. Prompts Verification
  // ---------------------------------------------------------------------------
  console.log('\n5. Testing Central Prompts:');
  assert(
    EXTRACTION_SYSTEM_PROMPT.includes('[?word?]'),
    'EXTRACTION_SYSTEM_PROMPT specifies [?word?] marker rule'
  );
  assert(
    CLEANUP_SYSTEM_PROMPT.includes('NEVER change, approximate, or re-calculate numbers'),
    'CLEANUP_SYSTEM_PROMPT forbids changing formulas and numbers'
  );

  // ---------------------------------------------------------------------------
  // 6. Rate Limit Recovery & Retry Backoff Tests
  // ---------------------------------------------------------------------------
  console.log('\n6. Testing Rate Limit Recovery & Retry Backoff:');
  const userGroqError =
    'Groq vision extraction error: Rate limit reached for model `qwen/qwen3.8-27b` in organization `org_01ks5qq6p0epv9qmpweb3en0h8` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Used 7154, Requested 2495. Please try again in 12.3675s. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing';

  const parsedDelay = extractRateLimitDelayMs(userGroqError);
  assert(
    parsedDelay !== null && parsedDelay >= 13800 && parsedDelay <= 14000,
    `Correctly extracts 12.3675s rate limit wait (+1.5s margin -> ${parsedDelay}ms)`
  );

  const retryAfterError = 'Groq API extraction failed with HTTP 429 (retry-after: 5s)';
  const parsedRetryAfter = extractRateLimitDelayMs(retryAfterError);
  assert(
    parsedRetryAfter !== null && parsedRetryAfter === 6500,
    `Correctly parses retry-after: 5s (+1.5s margin -> ${parsedRetryAfter}ms)`
  );

  // Test retryWithBackoff with transient error
  let attemptsMade = 0;
  const retryResult = await retryWithBackoff(
    async () => {
      attemptsMade++;
      if (attemptsMade < 2) {
        throw new Error('Transient network glitch');
      }
      return 'recovered_data';
    },
    2,
    10 // fast 10ms delay for unit test
  );
  assert(retryResult === 'recovered_data', 'retryWithBackoff recovers after transient failure');
  assert(attemptsMade === 2, `retryWithBackoff performed exactly 2 attempts (took ${attemptsMade})`);

  console.log(`\n======================================================`);
  console.log(`Pipeline Unit Test Results: ${passed} passed, ${failed} failed.`);
  console.log(`======================================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
}

runPipelineUnitTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
