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
import { normalizeBox, type FigureBox, type FigureRotation } from '@/lib/figures/crop';

/**
 * A drawing the model found on the page. Boxes are checked later
 * (normalizeBox), so a bad box drops that figure, not the whole page.
 */
export const pageFigureSchema = z.object({
  box_2d: z.array(z.number()),
  caption: z.string().default(''),
  /** Edge of the image the tops of the drawing's letters point to. */
  text_up: z.string().default('top'),
});

/** Clockwise turn that makes writing upright, from where its tops point. */
export function rotationForTextUp(textUp: string): FigureRotation {
  const edge = textUp.trim().toLowerCase();
  if (edge === 'right') return 270;
  if (edge === 'bottom') return 180;
  if (edge === 'left') return 90;
  return 0;
}

/**
 * Strict Zod schema for the combined per-page Gemini response. "figures"
 * (Phase 7) is optional so older or partial answers still parse.
 */
export const combinedPageResponseSchema = z
  .object({
    raw_lines: z.array(extractedLineSchema),
    cleaned_markdown: z.string(),
    uncertain_words: z.array(z.string()),
    figures: z.array(pageFigureSchema).optional(),
  })
  .strict();

export type CombinedPageResponse = z.infer<typeof combinedPageResponseSchema>;

/** A usable drawing: index matches the [[figure:N]] marker in cleaned_markdown. */
export interface PageFigure {
  index: number;
  box: FigureBox;
  caption: string;
  rotation: FigureRotation;
}

export interface CombinedPageResult {
  raw_lines: ExtractedLine[];
  cleaned_markdown: string;
  uncertain_words: string[];
  figures: PageFigure[];
  model: string;
}

/** Keeps figures with a usable box; indexes stay as the model numbered them (1-based). */
export function usableFigures(figures: z.infer<typeof pageFigureSchema>[] | undefined): PageFigure[] {
  return (figures ?? []).slice(0, 8).flatMap((f, i) => {
    const box = normalizeBox(f.box_2d);
    return box ? [{ index: i + 1, box, caption: f.caption.trim(), rotation: rotationForTextUp(f.text_up) }] : [];
  });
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
    figures: {
      type: Type.ARRAY,
      description: 'Drawings on the page (graphs, trees, flowcharts, charts, sketches); [] if none.',
      items: {
        type: Type.OBJECT,
        properties: {
          box_2d: {
            type: Type.ARRAY,
            description: '[ymin, xmin, ymax, xmax] of the drawing, integers 0-1000.',
            items: { type: Type.INTEGER },
          },
          caption: { type: Type.STRING, description: 'Short plain description of the drawing.' },
          text_up: {
            type: Type.STRING,
            enum: ['top', 'right', 'bottom', 'left'],
            description: 'Edge of the image that the tops of the letters in the drawing point to.',
          },
        },
        required: ['box_2d', 'caption', 'text_up'],
      },
    },
  },
  required: ['raw_lines', 'cleaned_markdown', 'uncertain_words', 'figures'],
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
    figures: usableFigures(validated.data.figures),
    model,
  };
}
