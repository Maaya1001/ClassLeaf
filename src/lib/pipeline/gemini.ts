import { GoogleGenAI, type GenerateContentParameters } from '@google/genai';

/**
 * Minimal interface over GoogleGenAI so pipeline stages and tests can
 * cleanly inject or mock the Gemini client.
 */
export interface GeminiClient {
  models: {
    generateContent(params: GenerateContentParameters): Promise<{ text?: string }>;
  };
}

/**
 * Creates a server-side Gemini client with the given API key.
 */
export function createGeminiClient(apiKey: string): GeminiClient {
  return new GoogleGenAI({ apiKey });
}

function getErrorStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null) {
    const record = err as Record<string, unknown>;
    if (typeof record.status === 'number') return record.status;
    if (typeof record.statusCode === 'number') return record.statusCode;
  }
  return undefined;
}

function extractGeminiRetrySeconds(message: string): string | null {
  const retryDelayMatch = message.match(/"retryDelay"\s*:\s*"([\d.]+)s"/i);
  if (retryDelayMatch?.[1]) return retryDelayMatch[1];

  const retryInMatch = message.match(/(?:retry|try again) in ([\d.]+)s/i);
  if (retryInMatch?.[1]) return retryInMatch[1];

  return null;
}

function getRawErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null) {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === 'string') return msg;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

export class GeminiPipelineError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'GeminiPipelineError';
    this.status = status;
  }
}

/**
 * Logs the full Gemini provider error server-side only, and throws a concise,
 * mapped Error whose message works with orchestrator retry and error handling
 * without exposing raw provider error bodies to the browser.
 */
export function throwMappedGeminiError(err: unknown, stageLabel: string): never {
  console.error(`[GEMINI:${stageLabel}] Full provider error (server-only):`, err);

  const rawMessage = getRawErrorMessage(err);
  const lower = rawMessage.toLowerCase();
  const status = getErrorStatus(err);

  if (
    status === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    const retrySeconds = extractGeminiRetrySeconds(rawMessage);
    const retryHint = retrySeconds ? ` (retry-after: ${retrySeconds}s)` : '';
    throw new GeminiPipelineError(
      `Gemini ${stageLabel} rate limit exceeded${status ? ` (HTTP ${status})` : ''}${retryHint}`,
      status ?? 429
    );
  }

  if (
    status === 401 ||
    status === 403 ||
    lower.includes('api key not valid') ||
    lower.includes('api_key_invalid') ||
    lower.includes('invalid api key') ||
    lower.includes('permission_denied')
  ) {
    const mappedStatus = status === 401 || status === 403 ? status : 401;
    console.error(
      `[GEMINI:${stageLabel}] Configuration/authentication error (HTTP ${mappedStatus}): check GEMINI_API_KEY on server.`
    );
    throw new GeminiPipelineError(
      `Gemini ${stageLabel} failed: Invalid API key or unauthorized (HTTP ${mappedStatus})`,
      mappedStatus
    );
  }

  if (
    status === 504 ||
    lower.includes('timeout') ||
    lower.includes('deadline_exceeded') ||
    lower.includes('aborted')
  ) {
    throw new GeminiPipelineError(
      `Timeout: Gemini ${stageLabel} request timed out`,
      status ?? 504
    );
  }

  throw new GeminiPipelineError(
    `Gemini ${stageLabel} request failed${status ? ` (HTTP ${status})` : ''}`,
    status
  );
}
