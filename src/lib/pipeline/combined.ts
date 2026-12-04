import { z } from 'zod';
import { Type, type Schema } from '@google/genai';
import { getEnv } from '@/lib/env';
import {
  extractedLineSchema,
  normalizeUncertainTokens,
  type ExtractedLine,
} from '@/lib/pipeline/extract';
import {
  COMBINED_SYSTEM_PROMPT,
  buildCombinedUserPrompt,
} from '@/lib/pipeline/prompts';
import {
  createGeminiClient,
  throwMappedGeminiError,
  type GeminiClient,
} from '@/lib/pipeline/gemini';

/**
 * Strict 3-field Zod schema for the combined per-page Gemini response.
 */
export const combinedPageResponseSchema = z
  .object({
    raw_lines: z.array(extractedLineSchema),
    cleaned_markdown: z.string(),
    uncertain_words: z.array(z.string()),
  })
  .strict();

export type CombinedPageResponse = z.infer<typeof combinedPageResponseSchema>;

export interface CombinedPageResult {
  raw_lines: ExtractedLine[];
  cleaned_markdown: string;
  uncertain_words: string[];
  model: string;
}

export interface CombinedOptions {
  sessionTitle?: string;
  apiKey?: string;
  model?: string;
  temperature?: number;
  client?: GeminiClient;
}

/**
 * Gemini OpenAPI structured output schema matching combinedPageResponseSchema.
 */
export const combinedPageGeminiSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    raw_lines: {
      type: Type.ARRAY,
      description: 'Exact line-by-line transcription as read, with no corrections.',
      items: {
        type: Type.OBJECT,
        properties: {
          text: {
            type: Type.STRING,
            description: 'Transcribed line text with [?word?] markers for uncertain words.',
          },
          uncertainWords: {
            type: Type.ARRAY,
            description: 'Uncertain words appearing in this line.',
            items: {
              type: Type.STRING,
            },
          },
        },
        required: ['text', 'uncertainWords'],
      },
    },
    cleaned_markdown: {
      type: Type.STRING,
      description: 'Cleaned Markdown version preserving numbers, formulas, technical terms, and [?word?] markers.',
    },
    uncertain_words: {
      type: Type.ARRAY,
      description: 'Flat list of all words on the page the model was unsure about.',
      items: {
        type: Type.STRING,
      },
    },
  },
  required: ['raw_lines', 'cleaned_markdown', 'uncertain_words'],
};

function foldPageUncertainWordsIntoLines(
  rawLines: ExtractedLine[],
  pageUncertainWords: string[]
): { lines: ExtractedLine[]; allUncertainWords: string[] } {
  const normalizedLines = rawLines.map(normalizeUncertainTokens);

  // Merge flat uncertain_words + line uncertainWords + inline [?word?] from lines
  const allUncertainSet = new Set<string>();
  for (const line of normalizedLines) {
    for (const w of line.uncertainWords) {
      if (w.trim()) allUncertainSet.add(w.trim());
    }
  }
  for (const w of pageUncertainWords) {
    if (w && w.trim()) allUncertainSet.add(w.trim());
  }

  // Ensure every page-level uncertain word is tracked inside raw_lines.uncertainWords
  // so Stage 5 verifyAndFlag flags every uncertain word cleanly without another model call.
  if (normalizedLines.length > 0 && allUncertainSet.size > 0) {
    const trackedLower = new Set(
      normalizedLines.flatMap((l) => l.uncertainWords.map((w) => w.toLowerCase()))
    );

    for (const word of allUncertainSet) {
      if (trackedLower.has(word.toLowerCase())) continue;

      const matchingLine = normalizedLines.find((l) =>
        l.text.toLowerCase().includes(word.toLowerCase())
      );
      if (matchingLine) {
        matchingLine.uncertainWords.push(word);
      } else {
        normalizedLines[0].uncertainWords.push(word);
      }
      trackedLower.add(word.toLowerCase());
    }
  }

  return {
    lines: normalizedLines,
    allUncertainWords: Array.from(allUncertainSet),
  };
}

/**
 * Combined Stage 3 + Stage 4 call for a single manuscript page.
 * Returns structured raw_lines, cleaned_markdown, and uncertain_words validated via Zod.
 */
export async function extractAndCleanPage(
  imageBuffer: Buffer,
  mimeType: string = 'image/jpeg',
  options: CombinedOptions = {}
): Promise<CombinedPageResult> {
  const env = getEnv();
  const apiKey = options.apiKey || env.geminiApiKey;
  const model = options.model || env.geminiVisionModel;

  if (!options.client && !apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const client = options.client ?? createGeminiClient(apiKey!);
  const base64Data = imageBuffer.toString('base64');
  const userPrompt = buildCombinedUserPrompt(options.sessionTitle);

  let response: { text?: string };
  try {
    response = await client.models.generateContent({
      model,
      contents: [
        {
          inlineData: {
            mimeType,
            data: base64Data,
          },
        },
        {
          text: userPrompt,
        },
      ],
      config: {
        systemInstruction: COMBINED_SYSTEM_PROMPT,
        responseMimeType: 'application/json',
        responseSchema: combinedPageGeminiSchema,
        temperature: options.temperature ?? 0.1,
      },
    });
  } catch (err) {
    throwMappedGeminiError(err, 'combined extraction');
  }

  const contentString = response.text;
  if (!contentString) {
    throw new Error('Gemini combined model returned empty response.');
  }

  const sanitizedJson = contentString
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/\s*```$/, '');

  let parsed: unknown;
  try {
    parsed = JSON.parse(sanitizedJson);
  } catch (err) {
    throw new Error(
      `Failed to parse combined model JSON output: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const validated = combinedPageResponseSchema.safeParse(parsed);
  if (!validated.success) {
    throw new Error(
      `Combined extraction failed schema validation: ${validated.error.message}`
    );
  }

  const { lines, allUncertainWords } = foldPageUncertainWordsIntoLines(
    validated.data.raw_lines,
    validated.data.uncertain_words
  );

  // Also ensure any [?word?] markers in cleaned_markdown are represented in uncertain_words
  const markdownMarkers = validated.data.cleaned_markdown.match(/\[\?([^?]+)\?\]/g) || [];
  for (const m of markdownMarkers) {
    const token = m.replace(/^\[\?|\?\]$/g, '').trim();
    if (token && !allUncertainWords.some((w) => w.toLowerCase() === token.toLowerCase())) {
      allUncertainWords.push(token);
    }
  }

  return {
    raw_lines: lines,
    cleaned_markdown: validated.data.cleaned_markdown.trim(),
    uncertain_words: allUncertainWords,
    model,
  };
}
