import { z } from 'zod';
import { Type, type Schema } from '@google/genai';
import { getEnv } from '@/lib/env';
import {
  EXTRACTION_SYSTEM_PROMPT,
  EXTRACTION_USER_PROMPT,
} from '@/lib/pipeline/prompts';
import {
  createGeminiClient,
  throwMappedGeminiError,
  type GeminiClient,
} from '@/lib/pipeline/gemini';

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

export interface ExtractOptions {
  apiKey?: string;
  model?: string;
  client?: GeminiClient;
}

/**
 * Gemini OpenAPI structured output schema matching extractionResponseSchema.
 */
export const extractionResponseGeminiSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    lines: {
      type: Type.ARRAY,
      description: 'Transcribed handwritten lines in logical reading order.',
      items: {
        type: Type.OBJECT,
        properties: {
          text: {
            type: Type.STRING,
            description: 'Transcribed line text with [?word?] markers for uncertain words.',
          },
          uncertainWords: {
            type: Type.ARRAY,
            description: 'Uncertain or ambiguous words marked in this line.',
            items: {
              type: Type.STRING,
            },
          },
        },
        required: ['text', 'uncertainWords'],
      },
    },
  },
  required: ['lines'],
};

/**
 * ONE Unified Extraction Interface
 * Allows swapping the vision engine (Gemini vision model, dedicated OCR, etc.)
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

function parseAndValidateExtractionJson(contentString: string): ExtractionResult {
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

  const normalizedLines = validated.data.lines.map(normalizeUncertainTokens);
  const rawText = normalizedLines.map((l) => l.text).join('\n');

  return {
    lines: normalizedLines,
    rawText,
  };
}

/**
 * Default implementation of TextExtractor using Google Gemini Vision Models.
 * Reads GEMINI_VISION_MODEL from environment (e.g., gemini-3.5-flash-lite).
 */
export class GeminiVisionExtractor implements TextExtractor {
  private apiKey: string;
  private model: string;
  private client?: GeminiClient;

  constructor(apiKey?: string, model?: string, client?: GeminiClient) {
    const env = getEnv();
    this.apiKey = apiKey || env.geminiApiKey || '';
    this.model = model || env.geminiVisionModel;
    this.client = client;
  }

  async extractText(
    imageBuffer: Buffer,
    mimeType: string = 'image/jpeg'
  ): Promise<ExtractionResult> {
    if (!this.client && !this.apiKey) {
      throw new Error('GEMINI_API_KEY is not configured on the server.');
    }

    const client = this.client ?? createGeminiClient(this.apiKey);
    const base64Data = imageBuffer.toString('base64');

    let response: { text?: string };
    try {
      response = await client.models.generateContent({
        model: this.model,
        contents: [
          {
            inlineData: {
              mimeType,
              data: base64Data,
            },
          },
          {
            text: EXTRACTION_USER_PROMPT,
          },
        ],
        config: {
          systemInstruction: EXTRACTION_SYSTEM_PROMPT,
          responseMimeType: 'application/json',
          responseSchema: extractionResponseGeminiSchema,
          temperature: 0.1,
        },
      });
    } catch (err) {
      throwMappedGeminiError(err, 'vision extraction');
    }

    const contentString = response.text;
    if (!contentString) {
      throw new Error('Gemini vision model returned empty response.');
    }

    return parseAndValidateExtractionJson(contentString);
  }
}

/**
 * Legacy Groq implementation of TextExtractor (left unused after migration to Gemini).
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

    return parseAndValidateExtractionJson(contentString);
  }
}

/**
 * Singleton / Default instance function
 */
export async function extractText(
  imageBuffer: Buffer,
  mimeType: string = 'image/jpeg',
  options?: ExtractOptions
): Promise<ExtractionResult> {
  const extractor = new GeminiVisionExtractor(
    options?.apiKey,
    options?.model,
    options?.client
  );
  return extractor.extractText(imageBuffer, mimeType);
}
