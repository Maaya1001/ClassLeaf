import { getEnv } from '@/lib/env';
import { ExtractedLine } from '@/lib/pipeline/extract';
import {
  CLEANUP_SYSTEM_PROMPT,
  buildCleanupUserPrompt,
} from '@/lib/pipeline/prompts';
import {
  createGeminiClient,
  throwMappedGeminiError,
  type GeminiClient,
} from '@/lib/pipeline/gemini';

export interface CleanOptions {
  sessionTitle?: string;
  apiKey?: string;
  model?: string;
  temperature?: number;
  client?: GeminiClient;
}

export interface CleanResult {
  markdown: string;
  model: string;
}

function finalizeCleanMarkdown(
  content: string,
  extractedLines: ExtractedLine[]
): string {
  let sanitized = content.trim();
  if (sanitized.startsWith('```markdown') && sanitized.endsWith('```')) {
    sanitized = sanitized.slice(11, -3).trim();
  } else if (sanitized.startsWith('```') && sanitized.endsWith('```')) {
    sanitized = sanitized.slice(3, -3).trim();
  }

  // Safeguard: Ensure extracted [?word?] markers weren't accidentally erased
  for (const line of extractedLines) {
    const uncertainMatches = line.text.match(/\[\?([^?]+)\?\]/g) || [];
    for (const marker of uncertainMatches) {
      if (!sanitized.includes(marker)) {
        console.warn(`Warning: Model omitted uncertainty marker ${marker}`);
      }
    }
  }

  return sanitized;
}

/**
 * Stage 4: Clean and Structure
 *
 * Sends extracted lines to Google Gemini model (GEMINI_VISION_MODEL) to generate
 * formatted markdown while strictly:
 * - Fixing minor spelling and grammar in prose.
 * - Preserving all formulas, numbers, and technical terms.
 * - Keeping all [?word?] uncertainty markers intact.
 */
export async function cleanAndStructure(
  extractedLines: ExtractedLine[],
  options: CleanOptions = {}
): Promise<CleanResult> {
  const env = getEnv();
  const apiKey = options.apiKey || env.geminiApiKey;
  const model = options.model || env.geminiVisionModel;

  if (!options.client && !apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  if (!extractedLines || extractedLines.length === 0) {
    return {
      markdown: '',
      model,
    };
  }

  const client = options.client ?? createGeminiClient(apiKey!);
  const userPrompt = buildCleanupUserPrompt(
    extractedLines,
    options.sessionTitle
  );

  let response: { text?: string };
  try {
    response = await client.models.generateContent({
      model,
      contents: [{ text: userPrompt }],
      config: {
        systemInstruction: CLEANUP_SYSTEM_PROMPT,
        temperature: options.temperature ?? 0.2,
      },
    });
  } catch (err) {
    throwMappedGeminiError(err, 'cleanup');
  }

  const content = response.text;
  if (!content) {
    throw new Error('Gemini cleanup model returned empty content.');
  }

  return {
    markdown: finalizeCleanMarkdown(content, extractedLines),
    model,
  };
}

/**
 * Legacy Groq Stage 4 implementation (left unused after migration to Gemini).
 */
export async function cleanAndStructureWithGroq(
  extractedLines: ExtractedLine[],
  options: CleanOptions = {}
): Promise<CleanResult> {
  const env = getEnv();
  const apiKey = options.apiKey || env.groqApiKey;
  const model = options.model || env.groqTextModel;

  if (!apiKey) {
    throw new Error('GROQ_API_KEY is not configured on the server.');
  }

  if (!extractedLines || extractedLines.length === 0) {
    return {
      markdown: '',
      model,
    };
  }

  const userPrompt = buildCleanupUserPrompt(
    extractedLines,
    options.sessionTitle
  );

  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: 'system',
          content: CLEANUP_SYSTEM_PROMPT,
        },
        {
          role: 'user',
          content: userPrompt,
        },
      ],
      temperature: options.temperature ?? 0.2,
    }),
  });

  if (!response.ok) {
    const errorJson = await response.json().catch(() => ({}));
    const errorMessage =
      errorJson?.error?.message ||
      `Groq API clean stage failed with HTTP ${response.status}`;
    const retryAfter = response.headers.get('retry-after');
    throw new Error(
      `Groq cleanup error: ${errorMessage}${
        retryAfter ? ` (retry-after: ${retryAfter}s)` : ''
      }`
    );
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content;

  if (!content) {
    throw new Error('Groq text cleanup model returned empty content.');
  }

  return {
    markdown: finalizeCleanMarkdown(content, extractedLines),
    model,
  };
}
