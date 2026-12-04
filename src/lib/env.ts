import { z } from 'zod';

export const envSchema = z.object({
  // Supabase public / server variables (supports both standard Next.js prefix and direct names)
  NEXT_PUBLIC_SUPABASE_URL: z
    .string()
    .url('NEXT_PUBLIC_SUPABASE_URL must be a valid URL')
    .optional(),
  SUPABASE_URL: z.string().url('SUPABASE_URL must be a valid URL').optional(),

  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(1, 'NEXT_PUBLIC_SUPABASE_ANON_KEY is required').optional(),
  SUPABASE_ANON_KEY: z.string().min(1, 'SUPABASE_ANON_KEY is required').optional(),

  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).optional(),
  SUPABASE_SERVICE_KEY: z.string().min(1).optional(),
  SUPABASE_JWT_SECRET: z.string().optional(),

  // Groq configuration (server-only, legacy unused fallback)
  GROQ_API_KEY: z.string().min(1).optional(),
  GROQ_VISION_MODEL: z.string().default('qwen/qwen3.8-27b'),
  GROQ_TEXT_MODEL: z.string().default('qwen/qwen3.8-27b'),

  // Gemini configuration (server-only)
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_VISION_MODEL: z.string().default('gemini-3.5-flash-lite'),
  GEMINI_FALLBACK_MODEL: z.string().default('gemini-3.8-flash'),
  GEMINI_MIN_INTERVAL_MS: z.preprocess(
    (val) => (val === '' || val === undefined || val === null ? undefined : Number(val)),
    z
      .number()
      .int('GEMINI_MIN_INTERVAL_MS must be an integer')
      .min(0, 'GEMINI_MIN_INTERVAL_MS must be >= 0')
      .default(6500)
  ),
  PIPELINE_MODE: z.preprocess(
    (val) => (val === '' || val === undefined || val === null ? undefined : val),
    z.enum(['separate', 'combined']).default('separate')
  ),

  // Rolling 24h page caps (server-only)
  MAX_PAGES_PER_USER_PER_DAY: z.preprocess(
    (val) => (val === '' || val === undefined || val === null ? undefined : Number(val)),
    z
      .number()
      .int('MAX_PAGES_PER_USER_PER_DAY must be an integer')
      .min(1, 'MAX_PAGES_PER_USER_PER_DAY must be >= 1')
      .default(60)
  ),
  GLOBAL_DAILY_PAGE_CAP: z.preprocess(
    (val) => (val === '' || val === undefined || val === null ? undefined : Number(val)),
    z
      .number()
      .int('GLOBAL_DAILY_PAGE_CAP must be an integer')
      .min(1, 'GLOBAL_DAILY_PAGE_CAP must be >= 1')
      .default(200)
  ),

  NEXT_PUBLIC_SITE_URL: z.string().url().default('http://localhost:3000'),
});

/**
 * Variables that MUST be present for the server to run. Each entry lists the
 * accepted names (aliases); any one of them satisfies the requirement.
 */
export const REQUIRED_RUNTIME_ENV: ReadonlyArray<readonly string[]> = [
  ['GEMINI_API_KEY'],
  ['SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SERVICE_KEY'],
];

/**
 * Variables that are recommended; missing ones only produce a warning.
 */
export const RECOMMENDED_RUNTIME_ENV: ReadonlyArray<readonly string[]> = [
  ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_URL'],
  ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_ANON_KEY'],
];

export interface RuntimeEnvValidationResult {
  skipped: boolean;
  missingRequired: string[];
  missingRecommended: string[];
  invalid: string[];
}

export class EnvValidationError extends Error {
  readonly missingRequired: string[];
  readonly invalid: string[];

  constructor(missingRequired: string[], invalid: string[]) {
    const parts: string[] = [];
    if (missingRequired.length > 0) {
      parts.push(`missing required: ${missingRequired.join(', ')}`);
    }
    if (invalid.length > 0) {
      parts.push(`invalid: ${invalid.join(', ')}`);
    }
    super(`Server environment validation failed (${parts.join('; ')})`);
    this.name = 'EnvValidationError';
    this.missingRequired = missingRequired;
    this.invalid = invalid;
  }
}

/**
 * Validates server environment variables at boot.
 *
 * - Skipped entirely during `next build` (NEXT_PHASE === 'phase-production-build'),
 *   so builds never fail when runtime secrets are absent.
 * - Never logs or returns secret VALUES, only variable NAMES.
 * - Throws EnvValidationError when a required variable is missing or a
 *   provided variable has an invalid format.
 */
export function validateRuntimeEnv(
  source: Record<string, string | undefined> = process.env,
  logger: Pick<Console, 'warn' | 'error'> = console
): RuntimeEnvValidationResult {
  if (source.NEXT_PHASE === 'phase-production-build') {
    return { skipped: true, missingRequired: [], missingRecommended: [], invalid: [] };
  }

  // Normalize: trim, strip wrapping quotes, and treat empty strings as unset.
  const normalized: Record<string, string> = {};
  for (const key of Object.keys(envSchema.shape)) {
    const raw = source[key]?.trim().replace(/^['"]|['"]$/g, '');
    if (raw !== undefined && raw !== '') normalized[key] = raw;
  }

  const isSet = (names: readonly string[]) => names.some((n) => normalized[n] !== undefined);
  const missingRequired = REQUIRED_RUNTIME_ENV.filter((names) => !isSet(names)).map((names) =>
    names.join(' or ')
  );
  const missingRecommended = RECOMMENDED_RUNTIME_ENV.filter((names) => !isSet(names)).map(
    (names) => names.join(' or ')
  );

  const parsed = envSchema.safeParse(normalized);
  const invalid = parsed.success
    ? []
    : Array.from(new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'unknown'))));

  if (missingRecommended.length > 0) {
    logger.warn(
      `[ENV] Recommended environment variables not set (using fallbacks): ${missingRecommended.join(', ')}`
    );
  }

  if (missingRequired.length > 0 || invalid.length > 0) {
    const error = new EnvValidationError(missingRequired, invalid);
    logger.error(`[ENV] ${error.message}`);
    throw error;
  }

  return { skipped: false, missingRequired, missingRecommended, invalid };
}

export type Env = z.infer<typeof envSchema>;

export function getEnv(): {
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseServiceKey?: string;
  supabaseJwtSecret?: string;
  groqApiKey?: string;
  groqVisionModel: string;
  groqTextModel: string;
  geminiApiKey?: string;
  geminiVisionModel: string;
  geminiFallbackModel: string;
  geminiMinIntervalMs: number;
  pipelineMode: 'separate' | 'combined';
  maxPagesPerUserPerDay: number;
  globalDailyPageCap: number;
  siteUrl: string;
} {
  const sanitize = (val?: string) => val?.trim().replace(/^['"]|['"]$/g, '');

  const getVar = (name: string) => sanitize(process.env[name]);

  const supabaseUrl =
    getVar('NEXT_PUBLIC_SUPABASE_URL') ||
    getVar('SUPABASE_URL') ||
    'https://placeholder-project.supabase.co';

  const supabaseAnonKey =
    getVar('NEXT_PUBLIC_SUPABASE_ANON_KEY') ||
    getVar('SUPABASE_ANON_KEY') ||
    'placeholder-anon-key';

  const supabaseServiceKey =
    getVar('SUPABASE_SERVICE_ROLE_KEY') ||
    getVar('SUPABASE_SERVICE_KEY');
  const supabaseJwtSecret = getVar('SUPABASE_JWT_SECRET');
  const groqApiKey = getVar('GROQ_API_KEY');
  const groqVisionModel =
    getVar('GROQ_VISION_MODEL') || 'qwen/qwen3.8-27b';
  const groqTextModel =
    getVar('GROQ_TEXT_MODEL') || 'qwen/qwen3.8-27b';
  const geminiApiKey = getVar('GEMINI_API_KEY');
  const geminiVisionModel =
    getVar('GEMINI_VISION_MODEL') || 'gemini-3.5-flash-lite';
  const geminiFallbackModel =
    getVar('GEMINI_FALLBACK_MODEL') || 'gemini-3.8-flash';
  const rawMinInterval = getVar('GEMINI_MIN_INTERVAL_MS');
  const parsedMinInterval =
    rawMinInterval !== undefined && rawMinInterval !== ''
      ? Number(rawMinInterval)
      : NaN;
  const geminiMinIntervalMs =
    Number.isFinite(parsedMinInterval) && parsedMinInterval >= 0
      ? Math.floor(parsedMinInterval)
      : 6500;
  const rawPipelineMode = getVar('PIPELINE_MODE');
  const pipelineMode: 'separate' | 'combined' =
    rawPipelineMode === 'combined' ? 'combined' : 'separate';
  const parsePositiveInt = (name: string, fallback: number) => {
    const raw = getVar(name);
    const parsed = raw !== undefined && raw !== '' ? Number(raw) : NaN;
    return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
  };
  const maxPagesPerUserPerDay = parsePositiveInt('MAX_PAGES_PER_USER_PER_DAY', 60);
  const globalDailyPageCap = parsePositiveInt('GLOBAL_DAILY_PAGE_CAP', 200);
  const siteUrl =
    getVar('NEXT_PUBLIC_SITE_URL') || 'http://localhost:3000';

  return {
    supabaseUrl,
    supabaseAnonKey,
    supabaseServiceKey,
    supabaseJwtSecret,
    groqApiKey,
    groqVisionModel,
    groqTextModel,
    geminiApiKey,
    geminiVisionModel,
    geminiFallbackModel,
    geminiMinIntervalMs,
    pipelineMode,
    maxPagesPerUserPerDay,
    globalDailyPageCap,
    siteUrl,
  };
}
