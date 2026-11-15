import { z } from 'zod';
import fs from 'fs';
import path from 'path';

function readLocalEnvFile(): Record<string, string> {
  const result: Record<string, string> = {};
  try {
    const envPath = path.join(process.cwd(), '.env.local');
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, 'utf8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const [k, ...v] = trimmed.split('=');
        if (k && v.length) {
          result[k.trim()] = v.join('=').trim().replace(/^['"]|['"]$/g, '');
        }
      }
    }
  } catch {
    // Ignore file read errors in production/serverless
  }
  return result;
}

const envSchema = z.object({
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

  // Groq configuration (server-only)
  GROQ_API_KEY: z.string().min(1).optional(),
  GROQ_VISION_MODEL: z.string().default('llama-3.2-11b-vision-preview'),
  GROQ_TEXT_MODEL: z.string().default('llama-3.3-70b-versatile'),

  NEXT_PUBLIC_SITE_URL: z.string().url().default('http://localhost:3000'),
});

export type Env = z.infer<typeof envSchema>;

let validatedEnv: Env | null = null;

export function getEnv(): {
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseServiceKey?: string;
  supabaseJwtSecret?: string;
  groqApiKey?: string;
  groqVisionModel: string;
  groqTextModel: string;
  siteUrl: string;
} {
  const sanitize = (val?: string) => val?.trim().replace(/^['"]|['"]$/g, '');
  const localEnv = readLocalEnvFile();

  const getVar = (name: string) =>
    sanitize(process.env[name]) || localEnv[name];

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
    siteUrl,
  };
}
