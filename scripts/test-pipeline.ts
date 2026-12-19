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
  extractText,
} from '../src/lib/pipeline/extract';
import { cleanAndStructure } from '../src/lib/pipeline/clean';
import {
  extractAndCleanPage,
  combinedPageResponseSchema,
} from '../src/lib/pipeline/combined';
import {
  throwMappedGeminiError,
  type GeminiClient,
} from '../src/lib/pipeline/gemini';
import { verifyAndFlag, levenshteinDistance } from '../src/lib/pipeline/verify';
import {
  EXTRACTION_SYSTEM_PROMPT,
  CLEANUP_SYSTEM_PROMPT,
} from '../src/lib/pipeline/prompts';
import {
  extractRateLimitDelayMs,
  retryWithBackoff,
  executeWithRetryAndFallback,
  createJobCallPacer,
} from '../src/lib/pipeline/orchestrator';
import { envSchema, getEnv } from '../src/lib/env';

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
  const geminiQuotaError =
    'Gemini API RESOURCE_EXHAUSTED on model gemini-3.5-flash-lite. Please retry in 12.3675s.';

  const parsedDelay = extractRateLimitDelayMs(geminiQuotaError);
  assert(
    parsedDelay !== null && parsedDelay >= 13800 && parsedDelay <= 14000,
    `Correctly extracts 12.3675s rate limit wait (+1.5s margin -> ${parsedDelay}ms)`
  );

  const retryAfterError =
    'Gemini vision extraction rate limit exceeded (HTTP 429) (retry-after: 5s)';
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

  // ---------------------------------------------------------------------------
  // 7. Gemini Client Mocks: Extract, Clean, Fallback & Error Mapping
  // ---------------------------------------------------------------------------
  console.log('\n7. Testing Gemini Client Integration (Mocked):');

  let capturedExtractParams: unknown = null;
  const mockExtractClient: GeminiClient = {
    models: {
      generateContent: async (params) => {
        capturedExtractParams = params;
        return {
          text: JSON.stringify({
            lines: [
              {
                text: 'Eigenvalues satisfy det(A - [?lambda?]I) = 0',
                uncertainWords: [],
              },
            ],
          }),
        };
      },
    },
  };

  const sampleImg = Buffer.from('fake-png-bytes');
  const extractRes = await extractText(sampleImg, 'image/png', {
    client: mockExtractClient,
    model: 'gemini-3.5-flash-lite',
  });

  const extractCall = capturedExtractParams as {
    model: string;
    contents: Array<{ inlineData?: { mimeType: string; data: string }; text?: string }>;
    config: { responseMimeType: string; responseSchema?: unknown; systemInstruction?: string };
  };
  assert(extractCall?.model === 'gemini-3.5-flash-lite', 'Extraction calls configured Gemini vision model');
  assert(
    extractCall?.contents?.[0]?.inlineData?.mimeType === 'image/png' &&
      extractCall?.contents?.[0]?.inlineData?.data === sampleImg.toString('base64'),
    'Extraction sends base64 inlineData with matching mimeType'
  );
  assert(
    extractCall?.config?.responseMimeType === 'application/json' &&
      Boolean(extractCall?.config?.responseSchema),
    'Extraction uses Gemini structured output (application/json + responseSchema)'
  );
  assert(
    extractRes.lines.length === 1 && extractRes.lines[0].uncertainWords.includes('lambda'),
    'Extraction validates JSON with Zod and normalizes [?word?] markers'
  );

  let capturedCleanParams: unknown = null;
  const mockCleanClient: GeminiClient = {
    models: {
      generateContent: async (params) => {
        capturedCleanParams = params;
        return {
          text: '# Eigenvalues\n\nEigenvalues satisfy det(A - [?lambda?]I) = 0.',
        };
      },
    },
  };

  const cleanRes = await cleanAndStructure(extractRes.lines, {
    sessionTitle: 'Linear Algebra',
    client: mockCleanClient,
  });
  const cleanCall = capturedCleanParams as {
    model: string;
    config: { systemInstruction?: string };
  };
  assert(
    cleanCall?.model === 'gemini-3.5-flash-lite',
    `Cleanup defaults to GEMINI_VISION_MODEL (got ${cleanCall?.model})`
  );
  assert(
    cleanCall?.config?.systemInstruction === CLEANUP_SYSTEM_PROMPT,
    'Cleanup passes existing CLEANUP_SYSTEM_PROMPT'
  );
  assert(
    cleanRes.markdown.includes('[?lambda?]'),
    'Cleanup preserves [?word?] markers in returned markdown'
  );

  // Fallback model after retry exhaustion
  const calledModels: string[] = [];
  const fallbackRes = await executeWithRetryAndFallback(
    async (modelOverride) => {
      const usedModel = modelOverride || 'gemini-3.5-flash-lite';
      calledModels.push(usedModel);
      if (!modelOverride) {
        throw new Error('Transient primary failure');
      }
      return `ok-from-${usedModel}`;
    },
    5000,
    'Test fallback operation',
    'gemini-3.8-flash',
    undefined,
    undefined,
    2,
    5
  );
  assert(fallbackRes === 'ok-from-gemini-3.8-flash', 'Fallback model succeeds after primary retries exhaust');
  assert(
    calledModels.length === 4 && calledModels[3] === 'gemini-3.8-flash',
    `Tried primary 3 times then fallback ONCE (${JSON.stringify(calledModels)})`
  );

  // Mapped Gemini errors hide raw provider body
  let mapped429Message = '';
  try {
    throwMappedGeminiError(
      {
        status: 429,
        message: '{"error":{"code":429,"details":[{"retryDelay":"11s"}],"internalBlob":"SECRET_BODY"}}',
      },
      'vision extraction'
    );
  } catch (e) {
    mapped429Message = e instanceof Error ? e.message : String(e);
  }
  assert(
    mapped429Message.toLowerCase().includes('rate limit') &&
      mapped429Message.includes('retry-after: 11s') &&
      !mapped429Message.includes('SECRET_BODY'),
    'Maps Gemini 429 to rate-limit retry message without exposing raw provider body'
  );

  let mapped403Message = '';
  try {
    throwMappedGeminiError(
      { status: 403, message: 'API_KEY_INVALID sensitive provider details' },
      'cleanup'
    );
  } catch (e) {
    mapped403Message = e instanceof Error ? e.message : String(e);
  }
  assert(
    mapped403Message.toLowerCase().includes('invalid api key') &&
      !mapped403Message.includes('sensitive provider details'),
    'Maps Gemini 403 API key errors without exposing raw provider body'
  );

  // ---------------------------------------------------------------------------
  // 8. Fail-Fast & Retry Error Class Behavior (Step 1c)
  // ---------------------------------------------------------------------------
  console.log('\n8. Testing Error Class Retry & Fallback Behavior:');

  async function runErrorClassScenario(
    label: string,
    makeError: () => unknown,
    expectFallback: boolean,
    fallbackSucceeds: boolean = false
  ): Promise<{ primaryCalls: number; fallbackCalls: number; succeeded: boolean; errorMessage: string }> {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    let succeeded = false;
    let errorMessage = '';

    try {
      await executeWithRetryAndFallback(
        async (modelOverride) => {
          if (modelOverride) {
            fallbackCalls++;
            if (fallbackSucceeds) {
              return `recovered-${label}`;
            }
            throw makeError();
          }
          primaryCalls++;
          throw makeError();
        },
        5000,
        `Error class test (${label})`,
        'gemini-3.8-flash',
        undefined,
        undefined,
        2, // maxRetries = 2 -> up to 3 total primary attempts
        5
      );
      succeeded = true;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    assert(
      expectFallback ? fallbackCalls === 1 : fallbackCalls === 0,
      `${label}: fallback called=${fallbackCalls} (expected ${expectFallback ? 1 : 0})`
    );
    return { primaryCalls, fallbackCalls, succeeded, errorMessage };
  }

  // HTTP 401: 0 retries, no fallback
  const res401 = await runErrorClassScenario(
    'HTTP 401',
    () => {
      try {
        throwMappedGeminiError({ status: 401, message: 'Unauthorized key' }, 'extract');
      } catch (e) {
        return e;
      }
    },
    false
  );
  assert(
    res401.primaryCalls === 1 && !res401.succeeded,
    `HTTP 401 fails fast on primary (calls=${res401.primaryCalls}, no retries, no fallback)`
  );

  // HTTP 403: 0 retries, no fallback
  const res403 = await runErrorClassScenario(
    'HTTP 403',
    () => {
      try {
        throwMappedGeminiError({ status: 403, message: 'PERMISSION_DENIED' }, 'extract');
      } catch (e) {
        return e;
      }
    },
    false
  );
  assert(
    res403.primaryCalls === 1 && !res403.succeeded,
    `HTTP 403 fails fast on primary (calls=${res403.primaryCalls}, no retries, no fallback)`
  );

  // HTTP 404 (fallback succeeds): 0 retries on primary, straight to fallback once
  const res404Success = await runErrorClassScenario(
    'HTTP 404 (fallback succeeds)',
    () => {
      try {
        throwMappedGeminiError({ status: 404, message: 'Model not found' }, 'extract');
      } catch (e) {
        return e;
      }
    },
    true,
    true
  );
  assert(
    res404Success.primaryCalls === 1 && res404Success.succeeded,
    `HTTP 404 skips primary retries (calls=${res404Success.primaryCalls}) and succeeds via single fallback`
  );

  // HTTP 404 (fallback also fails): 0 retries on primary, fallback called once, fails job
  const res404Fail = await runErrorClassScenario(
    'HTTP 404 (fallback fails)',
    () => {
      try {
        throwMappedGeminiError({ status: 404, message: 'Fallback also not found' }, 'extract');
      } catch (e) {
        return e;
      }
    },
    true,
    false
  );
  assert(
    res404Fail.primaryCalls === 1 && !res404Fail.succeeded,
    `HTTP 404 fails after 1 primary + 1 fallback attempt (primaryCalls=${res404Fail.primaryCalls})`
  );

  // HTTP 400: 0 retries, no fallback
  const res400 = await runErrorClassScenario(
    'HTTP 400',
    () => {
      try {
        throwMappedGeminiError({ status: 400, message: 'Invalid image payload' }, 'extract');
      } catch (e) {
        return e;
      }
    },
    false
  );
  assert(
    res400.primaryCalls === 1 && !res400.succeeded,
    `HTTP 400 fails fast on primary (calls=${res400.primaryCalls}, no retries, no fallback)`
  );

  // HTTP 429: retries with rate-limit backoff (3 primary calls), then tries fallback once
  const res429 = await runErrorClassScenario(
    'HTTP 429',
    () => {
      try {
        throwMappedGeminiError(
          { status: 429, message: '{"error":{"details":[{"retryDelay":"0.01s"}]}}' },
          'extract'
        );
      } catch (e) {
        return e;
      }
    },
    true,
    true
  );
  assert(
    res429.primaryCalls === 3 && res429.succeeded,
    `HTTP 429 retried primary (calls=${res429.primaryCalls}) before trying fallback once`
  );

  // HTTP 500: retries with backoff (3 primary calls), then tries fallback once
  const res500 = await runErrorClassScenario(
    'HTTP 500',
    () => {
      try {
        throwMappedGeminiError({ status: 500, message: 'Internal server error' }, 'extract');
      } catch (e) {
        return e;
      }
    },
    true,
    false
  );
  assert(
    res500.primaryCalls === 3 && !res500.succeeded,
    `HTTP 500 retried primary (calls=${res500.primaryCalls}) before trying fallback once`
  );

  // HTTP 503: retries with backoff (3 primary calls), then tries fallback once
  const res503 = await runErrorClassScenario(
    'HTTP 503',
    () => {
      try {
        throwMappedGeminiError({ status: 503, message: 'Service unavailable' }, 'extract');
      } catch (e) {
        return e;
      }
    },
    true,
    true
  );
  assert(
    res503.primaryCalls === 3 && res503.succeeded,
    `HTTP 503 retried primary (calls=${res503.primaryCalls}) before trying fallback once`
  );

  // Network error: retries with backoff (3 primary calls), then tries fallback once
  const resNet = await runErrorClassScenario(
    'Network error',
    () => new Error('ECONNRESET socket hang up'),
    true,
    true
  );
  assert(
    resNet.primaryCalls === 3 && resNet.succeeded,
    `Network error retried primary (calls=${resNet.primaryCalls}) before trying fallback once`
  );

  // ---------------------------------------------------------------------------
  // 9. Configurable Call Pacing (Step 2c)
  // ---------------------------------------------------------------------------
  console.log('\n9. Testing Configurable Call Pacing (GEMINI_MIN_INTERVAL_MS):');

  const origMinInterval = process.env.GEMINI_MIN_INTERVAL_MS;
  delete process.env.GEMINI_MIN_INTERVAL_MS;
  assert(
    envSchema.parse({}).GEMINI_MIN_INTERVAL_MS === 6500 &&
      getEnv().geminiMinIntervalMs === 6500,
    'GEMINI_MIN_INTERVAL_MS defaults to 6500 when unset'
  );

  process.env.GEMINI_MIN_INTERVAL_MS = '';
  assert(
    envSchema.parse({ GEMINI_MIN_INTERVAL_MS: '' }).GEMINI_MIN_INTERVAL_MS === 6500 &&
      getEnv().geminiMinIntervalMs === 6500,
    'GEMINI_MIN_INTERVAL_MS defaults to 6500 when empty string'
  );

  process.env.GEMINI_MIN_INTERVAL_MS = '8000';
  assert(
    envSchema.parse({ GEMINI_MIN_INTERVAL_MS: '8000' }).GEMINI_MIN_INTERVAL_MS === 8000 &&
      getEnv().geminiMinIntervalMs === 8000,
    'GEMINI_MIN_INTERVAL_MS parses custom positive integer'
  );

  assert(
    !envSchema.safeParse({ GEMINI_MIN_INTERVAL_MS: '-100' }).success &&
      !envSchema.safeParse({ GEMINI_MIN_INTERVAL_MS: 'invalid' }).success,
    'envSchema rejects negative or non-numeric GEMINI_MIN_INTERVAL_MS'
  );

  if (origMinInterval === undefined) {
    delete process.env.GEMINI_MIN_INTERVAL_MS;
  } else {
    process.env.GEMINI_MIN_INTERVAL_MS = origMinInterval;
  }

  // Deterministic virtual clock test: verifies start-to-start interval across extract, retry, fallback, and cleanup
  let virtualTimeMs = 10_000;
  const waitedDurations: number[] = [];
  const pacerStarts: number[] = [];
  const virtualPacer = createJobCallPacer(
    6500,
    async (ms) => {
      waitedDurations.push(ms);
      virtualTimeMs += ms;
    },
    () => virtualTimeMs
  );

  const waitAndRecord = async () => {
    await virtualPacer.waitForSlot();
    pacerStarts.push(virtualTimeMs);
  };

  // Call 1: Page 1 extract (takes 1200ms) -> 0 wait expected
  await executeWithRetryAndFallback(
    async () => {
      virtualTimeMs += 1200;
      return 'page-1';
    },
    5000,
    'Pacing Page 1',
    'gemini-3.8-flash',
    undefined,
    undefined,
    1,
    10,
    waitAndRecord
  );

  // Call 2 & 3: Page 2 extract fails once with HTTP 500 (taking 500ms, plus 200ms backoff), then fallback runs (taking 300ms)
  let p2Attempts = 0;
  await executeWithRetryAndFallback(
    async (modelOverride) => {
      p2Attempts++;
      if (!modelOverride) {
        virtualTimeMs += 500;
        throw new Error('HTTP 500 transient');
      }
      virtualTimeMs += 300;
      return 'page-2-fallback';
    },
    5000,
    'Pacing Page 2',
    'gemini-3.8-flash',
    async () => {
      virtualTimeMs += 200;
    },
    undefined,
    1,
    1,
    waitAndRecord
  );

  // Call 4: Cleanup after last page (even immediately after Page 2 finishes)
  await executeWithRetryAndFallback(
    async () => {
      virtualTimeMs += 1000;
      return 'cleanup-ok';
    },
    5000,
    'Pacing Cleanup',
    'gemini-3.8-flash',
    undefined,
    undefined,
    1,
    10,
    waitAndRecord
  );

  assert(
    p2Attempts === 3 && pacerStarts.length === 5,
    `Pacer tracked all 5 Gemini calls (Page 1, Page 2 primary x2, Page 2 fallback, Cleanup) -> starts=${JSON.stringify(pacerStarts)}`
  );

  const gaps = pacerStarts.slice(1).map((t, idx) => t - pacerStarts[idx]);
  assert(
    gaps.every((gap) => gap >= 6500),
    `Every consecutive Gemini call start gap >= 6500ms including retry and cleanup (gaps=${JSON.stringify(gaps)}, waits=${JSON.stringify(waitedDurations)})`
  );

  // ---------------------------------------------------------------------------
  // 10. Combined Mode & PIPELINE_MODE Toggle (Step 3d)
  // ---------------------------------------------------------------------------
  console.log('\n10. Testing Combined Mode (Mocked Gemini Client) & PIPELINE_MODE:');

  // 10a. PIPELINE_MODE env validation
  const origPipelineMode = process.env.PIPELINE_MODE;
  delete process.env.PIPELINE_MODE;
  assert(
    envSchema.parse({}).PIPELINE_MODE === 'combined' &&
      getEnv().pipelineMode === 'combined',
    'PIPELINE_MODE defaults to "combined" when unset'
  );

  process.env.PIPELINE_MODE = '';
  assert(
    envSchema.parse({ PIPELINE_MODE: '' }).PIPELINE_MODE === 'combined' &&
      getEnv().pipelineMode === 'combined',
    'PIPELINE_MODE defaults to "combined" when empty string'
  );

  process.env.PIPELINE_MODE = 'separate';
  assert(
    envSchema.parse({ PIPELINE_MODE: 'separate' }).PIPELINE_MODE === 'separate' &&
      getEnv().pipelineMode === 'separate',
    'PIPELINE_MODE accepts "separate"'
  );

  assert(
    !envSchema.safeParse({ PIPELINE_MODE: 'invalid-mode' }).success,
    'envSchema rejects invalid PIPELINE_MODE values'
  );

  if (origPipelineMode === undefined) {
    delete process.env.PIPELINE_MODE;
  } else {
    process.env.PIPELINE_MODE = origPipelineMode;
  }

  // 10b. Normal page combined call
  let capturedCombinedParams: unknown = null;
  const normalCombinedClient: GeminiClient = {
    models: {
      generateContent: async (params) => {
        capturedCombinedParams = params;
        return {
          text: JSON.stringify({
            raw_lines: [
              { text: 'Lecture 4: Binary Search Trees', uncertainWords: [] },
              { text: 'Search complexity is O(log n) balanced', uncertainWords: [] },
            ],
            cleaned_markdown:
              '# Lecture 4: Binary Search Trees\n\nSearch complexity is O(log n) balanced.',
            uncertain_words: [],
          }),
        };
      },
    },
  };

  const normalCombined = await extractAndCleanPage(Buffer.from('normal-page'), 'image/jpeg', {
    sessionTitle: 'Algorithms',
    client: normalCombinedClient,
  });
  const combinedCall = capturedCombinedParams as {
    config: { responseMimeType: string; responseSchema?: { required?: string[] } };
  };
  assert(
    combinedCall?.config?.responseMimeType === 'application/json' &&
      JSON.stringify(combinedCall?.config?.responseSchema?.required) ===
        JSON.stringify(['raw_lines', 'cleaned_markdown', 'uncertain_words', 'figures']),
    'Combined mode uses Gemini structured JSON schema with its 4 required fields (figures added in Phase 7)'
  );
  const normalVerify = verifyAndFlag(normalCombined.raw_lines, normalCombined.cleaned_markdown);
  assert(
    normalVerify.flaggedCount === 0 && normalCombined.raw_lines.length === 2,
    'Normal combined page passes Zod validation with 0 flags'
  );

  // 10c. Combined page with uncertain words (both [?word?] and uncertain_words list)
  const uncertainCombinedClient: GeminiClient = {
    models: {
      generateContent: async () => ({
        text: JSON.stringify({
          raw_lines: [
            { text: 'Calculate [?eigenvalue?] of symmetric matrix', uncertainWords: ['eigenvalue'] },
            { text: 'Ensure isotropic distribution holds', uncertainWords: [] },
          ],
          cleaned_markdown:
            'Calculate [?eigenvalue?] of symmetric matrix.\n\nEnsure isotropic distribution holds.',
          uncertain_words: ['eigenvalue', 'isotropic'],
        }),
      }),
    },
  };
  const uncertainCombined = await extractAndCleanPage(Buffer.from('uncertain-page'), 'image/jpeg', {
    client: uncertainCombinedClient,
  });
  const uncertainVerify = verifyAndFlag(
    uncertainCombined.raw_lines,
    uncertainCombined.cleaned_markdown
  );
  const flaggedUncertainTokens = uncertainVerify.flags.map((f) => f.word.toLowerCase());
  assert(
    flaggedUncertainTokens.includes('eigenvalue') &&
      flaggedUncertainTokens.includes('isotropic'),
    `verifyAndFlag flags both [?eigenvalue?] and uncertain_words entry ("isotropic") -> ${JSON.stringify(flaggedUncertainTokens)}`
  );

  // 10d. Silent alteration detected by verifyAndFlag (cleaned_markdown changes word not in raw_lines)
  const alteredCombinedClient: GeminiClient = {
    models: {
      generateContent: async () => ({
        text: JSON.stringify({
          raw_lines: [{ text: 'The experiment proved the hypothesis', uncertainWords: [] }],
          cleaned_markdown: 'The experiment tested the hypothesis.',
          uncertain_words: [],
        }),
      }),
    },
  };
  const alteredCombined = await extractAndCleanPage(Buffer.from('altered-page'), 'image/jpeg', {
    client: alteredCombinedClient,
  });
  const alteredVerify = verifyAndFlag(
    alteredCombined.raw_lines,
    alteredCombined.cleaned_markdown
  );
  assert(
    alteredVerify.flags.some(
      (f) => f.reason === 'model_altered' && f.word.toLowerCase() === 'tested'
    ),
    'verifyAndFlag catches word changed beyond spelling in cleaned_markdown (proved -> tested)'
  );

  // 10e. Invalid JSON / wrong schema rejected by Zod (strict 3 fields) and handled without crash
  assert(
    !combinedPageResponseSchema.safeParse({
      raw_lines: [],
      cleaned_markdown: 'ok',
      uncertain_words: [],
      extra_field: 'not allowed',
    }).success,
    'combinedPageResponseSchema rejects unexpected extra fields (.strict())'
  );

  const malformedCombinedClient: GeminiClient = {
    models: {
      generateContent: async () => ({
        text: '{"raw_lines": "not-an-array"}',
      }),
    },
  };
  let zodRejected = false;
  try {
    await extractAndCleanPage(Buffer.from('bad-json-page'), 'image/jpeg', {
      client: malformedCombinedClient,
    });
  } catch (err) {
    zodRejected =
      err instanceof Error &&
      err.message.toLowerCase().includes('schema validation');
  }
  assert(zodRejected, 'Invalid combined JSON structure is rejected by Zod with clear error');

  // ---------------------------------------------------------------------------
  console.log('\n11. Testing Strengthened verifyAndFlag Silent-Change Detection:');
  // ---------------------------------------------------------------------------
  const silentLines = [
    { text: 'The reaction rate is 3.14 mol per second', uncertainWords: [] },
    { text: 'Kinetic energy equals 0.5 m v2', uncertainWords: [] },
    { text: 'Newton proved the theorem in 1687', uncertainWords: [] },
  ];

  // Number changed (3.14 -> 3.1), number dropped (1687), and a complete word substitution
  const alteredMarkdown =
    'The reaction rate is 3.1 mol per second\n\nKinetic energy equals 0.5 m v2\n\nGalileo demonstrated the theorem';
  const silentResult = verifyAndFlag(silentLines, alteredMarkdown);
  const alteredFlags = silentResult.flags.filter((f) => f.reason === 'model_altered');
  const alteredWords = alteredFlags.map((f) => f.word);

  assert(
    alteredFlags.some((f) => f.word === '31' && f.originalWord === '314'),
    `Changed/rounded number is flagged (3.14 -> 3.1) -> ${JSON.stringify(alteredWords)}`
  );
  assert(
    alteredFlags.some((f) => f.word === '1687' && f.position.charIndex === -1),
    'Dropped number (1687) is flagged with charIndex -1'
  );
  assert(
    alteredFlags.some((f) => f.word === 'galileo' && f.originalWord === undefined),
    'Complete word substitution (edit distance > 4: Newton -> Galileo) is flagged'
  );
  assert(
    alteredFlags.some((f) => f.word === 'demonstrated'),
    'High-distance substitution (proved -> demonstrated) is flagged'
  );
  assert(
    !alteredWords.includes('05') && !alteredWords.includes('v2'),
    'Unchanged numbers/formulas (0.5, v2) are not flagged'
  );

  const formattingOnly = verifyAndFlag(
    [
      { text: '1. Force equals mass times acceleration', uncertainWords: [] },
      { text: '2. Momentum is conserved', uncertainWords: [] },
    ],
    '## Notes\n\n- Force equals mass times acceleration \\(\\vec{F}\\)\n- Momentum is conserved'
  );
  assert(
    formattingOnly.flags.filter((f) => f.reason === 'model_altered').every((f) => f.word === 'notes'),
    `List renumbering and LaTeX commands are not flagged as changes -> ${JSON.stringify(formattingOnly.flags.map((f) => f.word))}`
  );

  const spellingOnly = verifyAndFlag(
    [{ text: 'The enviroment affects the experment', uncertainWords: [] }],
    'The environment affects the experiment'
  );
  assert(
    spellingOnly.flags.filter((f) => f.reason === 'model_altered').length === 0,
    'One-character spelling fixes are still not flagged'
  );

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
