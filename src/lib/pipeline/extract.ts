import { z } from 'zod';
import { getEnv } from '@/lib/env';
import {
  EXTRACTION_SYSTEM_PROMPT,
  EXTRACTION_USER_PROMPT,
} from '@/lib/pipeline/prompts';

// Zod schemas for validated structured extraction
export const extractedLineSchema = z.object({
  text: z.string(),
  uncertainWords: z.array(z.string()).default([]),
});

export const extractionResponseSchema = z.object({
  lines: z.array(extractedLineSchema),
});

export type ExtractedLine = z.infer<typeof extractedLineSchema>;
export type ExtractionResponse = z.infer<typeof extractionResponseSchema>;

export interface ExtractionResult {
  lines: ExtractedLine[];
  rawText: string;
}

/**
 * ONE Unified Extraction Interface
 * Allows swapping the vision engine (Groq vision model, dedicated OCR, etc.)
 * without changing the rest of the application.
 */
export interface TextExtractor {
  extractText(imageBuffer: Buffer, mimeType?: string): Promise<ExtractionResult>;
}

/**
 * Helper to extract inline [?word?] markers from line text
 * and ensure they are tracked in the uncertainWords list.
 */
export function normalizeUncertainTokens(line: ExtractedLine): ExtractedLine {
  const matches = line.text.match(/\[\?([^?]+)\?\]/g) || [];
  const foundWords = matches.map((m) => m.replace(/^\[\?|\?\]$/g, '').trim());

  const merged = Array.from(
    new Set([...line.uncertainWords, ...foundWords.filter(Boolean)])
  );

  return {
    text: line.text,
    uncertainWords: merged,
  };
}

/**
 * Default implementation of TextExtractor using Groq Vision Models.
 * Reads GROQ_VISION_MODEL from environment (e.g., qwen/qwen3.8-27b).
 */
export class GroqVisionExtractor implements TextExtractor {
  private apiKey: string;
  private model: string;

  constructor(apiKey?: string, model?: string) {
    const env = getEnv();
    this.apiKey = apiKey || env.groqApiKey || '';
    this.model = model || env.groqVisionModel;
  }

  async extractText(
    imageBuffer: Buffer,
    mimeType: string = 'image/jpeg'
  ): Promise<ExtractionResult> {
    if (!this.apiKey) {
      throw new Error('GROQ_API_KEY is not configured on the server.');
    }

    const base64Data = imageBuffer.toString('base64');
    const dataUrl = `data:${mimeType};base64,${base64Data}`;

    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          {
            role: 'system',
            content: EXTRACTION_SYSTEM_PROMPT,
          },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: EXTRACTION_USER_PROMPT,
              },
              {
                type: 'image_url',
                image_url: {
                  url: dataUrl,
                },
              },
            ],
          },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.1,
      }),
    });

    if (!response.ok) {
      const errorJson = await response.json().catch(() => ({}));
      const errorMessage =
        errorJson?.error?.message ||
        `Groq API extraction failed with HTTP ${response.status}`;
      const retryAfter = response.headers.get('retry-after');
      throw new Error(
        `Groq vision extraction error: ${errorMessage}${
          retryAfter ? ` (retry-after: ${retryAfter}s)` : ''
        }`
      );
    }

    const data = await response.json();
    const contentString = data.choices?.[0]?.message?.content;

    if (!contentString) {
      throw new Error('Groq vision model returned empty response.');
    }

    // Clean JSON response (strip markdown wrappers if present)
    const sanitizedJson = contentString
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/\s*```$/, '');

    let parsed: unknown;
    try {
      parsed = JSON.parse(sanitizedJson);
    } catch (err) {
      throw new Error(
        `Failed to parse vision model JSON output: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    const validated = extractionResponseSchema.safeParse(parsed);
    if (!validated.success) {
      throw new Error(
        `Vision extraction failed schema validation: ${validated.error.message}`
      );
    }

    // Normalize uncertain tokens in each line
    const normalizedLines = validated.data.lines.map(normalizeUncertainTokens);
    const rawText = normalizedLines.map((l) => l.text).join('\n');

    return {
      lines: normalizedLines,
      rawText,
    };
  }
}

/**
 * Singleton / Default instance function
 */
export async function extractText(
  imageBuffer: Buffer,
  mimeType: string = 'image/jpeg'
): Promise<ExtractionResult> {
  const extractor = new GroqVisionExtractor();
  return extractor.extractText(imageBuffer, mimeType);
}
