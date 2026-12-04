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

  NEXT_PUBLIC_SITE_URL: z.string().url().default('http://localhost:3000'),
});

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
    siteUrl,
  };
}
