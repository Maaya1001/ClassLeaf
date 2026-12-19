import { ExtractedLine } from '@/lib/pipeline/extract';
import { stripFigures } from '@/lib/figures/markdown';

export interface NoteFlag {
  word: string;
  reason: 'uncertain_extraction' | 'model_altered' | 'possible_misread';
  position: {
    charIndex: number;
    lineIndex?: number;
  };
  originalWord?: string;
}

export interface VerificationResult {
  flags: NoteFlag[];
  finalContent: string;
  flaggedCount: number;
}

/**
 * Standard Levenshtein Distance implementation
 */
export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array(n + 1).fill(0)
  );

  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1, // deletion
        dp[i][j - 1] + 1, // insertion
        dp[i - 1][j - 1] + cost // substitution
      );
    }
  }

  return dp[m][n];
}

/**
 * Strips markdown and punctuation for word-level comparison
 */
function cleanWordToken(token: string): string {
  return token.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

function hasDigit(token: string): boolean {
  return /\d/.test(token);
}

/**
 * Finds the first occurrence of a normalized token in the markdown, preferring a
 * whole-word match. Returns -1 if the token does not appear (e.g. a dropped number).
 */
function findTokenPosition(markdown: string, lowerMarkdown: string, token: string): number {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wholeWord = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').exec(markdown);
  if (wholeWord) return wholeWord.index;
  return lowerMarkdown.indexOf(token);
}

/**
 * Stage 5: Verify and Flag
 * 
 * - Detects and flags all [?word?] markers from extraction.
 * - Flags any words in extractedLines.uncertainWords.
 * - Compares original extracted lines with cleaned markdown to detect any
 *   words that were significantly altered beyond minor typo spelling corrections.
 * - Keeps [?word?] markers intact in final content.
 */
export function verifyAndFlag(
  extractedLines: ExtractedLine[],
  cleanedMarkdown: string
): VerificationResult {
  const flags: NoteFlag[] = [];
  const seenFlagKeys = new Set<string>();

  // 1. Identify all inline [?word?] markers in the cleaned markdown
  const markerRegex = /\[\?([^?]+)\?\]/g;
  let match: RegExpExecArray | null;

  while ((match = markerRegex.exec(cleanedMarkdown)) !== null) {
    const word = match[1].trim();
    const charIndex = match.index;

    // Calculate line index
    const precedingText = cleanedMarkdown.substring(0, charIndex);
    const lineIndex = precedingText.split('\n').length - 1;

    const flagKey = `${word}-${charIndex}`;
    if (!seenFlagKeys.has(flagKey)) {
      seenFlagKeys.add(flagKey);
      flags.push({
        word,
        reason: 'uncertain_extraction',
        position: {
          charIndex,
          lineIndex,
        },
      });
    }
  }

  // 2. Identify any uncertain words listed in extractedLines that may not have brackets
  const uncertainSet = new Set<string>();
  for (const line of extractedLines) {
    for (const w of line.uncertainWords) {
      if (w && w.trim()) {
        uncertainSet.add(w.trim().toLowerCase());
      }
    }
  }

  // Find occurrences of any remaining uncertain words in the cleaned text
  for (const uncWord of uncertainSet) {
    if (!uncWord) continue;
    // Word boundary search
    const wordRegex = new RegExp(`\\b${uncWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
    let uncMatch: RegExpExecArray | null;

    while ((uncMatch = wordRegex.exec(cleanedMarkdown)) !== null) {
      const charIndex = uncMatch.index;
      // Skip if inside an already flagged [?word?]
      const isInsideMarker =
        cleanedMarkdown.substring(Math.max(0, charIndex - 2), charIndex) === '[?' &&
        cleanedMarkdown.substring(charIndex + uncWord.length, charIndex + uncWord.length + 2) === '?]';

      if (isInsideMarker) continue;

      const precedingText = cleanedMarkdown.substring(0, charIndex);
      const lineIndex = precedingText.split('\n').length - 1;

      const flagKey = `${uncWord}-${charIndex}`;
      if (!seenFlagKeys.has(flagKey)) {
        seenFlagKeys.add(flagKey);
        flags.push({
          word: uncMatch[0],
          reason: 'uncertain_extraction',
          position: {
            charIndex,
            lineIndex,
          },
        });
      }
    }
  }

  // 3. Compare extracted words with cleaned markdown words to detect silent changes.
  // LaTeX command names (\frac, \alpha, ...) are formatting the cleanup step is allowed
  // to add, so they are removed before tokenizing the markdown.
  // List markers ("1.", "2)", "-") are also stripped on both sides so converting
  // between bullet and numbered lists is not reported as a changed number.
  const listMarker = /^\s*(?:[-*+]|\d+[.)])\s+/gm;
  // Figure lines (caption + id) are not transcription and are never compared.
  const markdownForComparison = stripFigures(cleanedMarkdown)
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(listMarker, '');

  const originalTokens = extractedLines
    .flatMap((l) => l.text.replace(listMarker, '').split(/\s+/))
    .map(cleanWordToken)
    .filter((w) => w.length > 0);
  const cleanedTokens = markdownForComparison
    .split(/\s+/)
    .map(cleanWordToken)
    .filter((w) => w.length > 0);

  const originalWordSet = new Set(originalTokens.filter((w) => w.length > 2 && !hasDigit(w)));
  const originalNumericSet = new Set(originalTokens.filter(hasDigit));
  const cleanedTokenSet = new Set(cleanedTokens);
  const lowerMarkdown = cleanedMarkdown.toLowerCase();

  const pushAlteredFlag = (word: string, originalWord: string | undefined) => {
    const wordPos = findTokenPosition(cleanedMarkdown, lowerMarkdown, word);
    const flagKey = `altered:${word}:${originalWord ?? ''}:${wordPos}`;
    if (seenFlagKeys.has(flagKey)) return;
    seenFlagKeys.add(flagKey);
    flags.push({
      word,
      ...(originalWord !== undefined ? { originalWord } : {}),
      reason: 'model_altered',
      position: {
        charIndex: wordPos,
        ...(wordPos >= 0
          ? { lineIndex: cleanedMarkdown.substring(0, wordPos).split('\n').length - 1 }
          : {}),
      },
    });
  };

  // 3a. Words: anything beyond a one-character spelling fix is flagged, including
  // complete substitutions (edit distance > 4) with no close original word.
  const seenCleanWords = new Set<string>();
  for (const cleanWord of cleanedTokens) {
    if (cleanWord.length <= 2 || hasDigit(cleanWord)) continue;
    if (originalWordSet.has(cleanWord) || seenCleanWords.has(cleanWord)) continue;
    seenCleanWords.add(cleanWord);

    let closestOriginal = '';
    let minDistance = Infinity;
    for (const orig of originalWordSet) {
      // Distance is at least the length difference; skip candidates that can't beat the best.
      if (Math.abs(orig.length - cleanWord.length) >= minDistance) continue;
      const dist = levenshteinDistance(cleanWord, orig);
      if (dist < minDistance) {
        minDistance = dist;
        closestOriginal = orig;
        if (dist <= 1) break;
      }
    }

    if (minDistance <= 1) continue; // minor spelling correction

    // Distance 2-4: likely an edit of a specific word. Greater: a different word entirely.
    pushAlteredFlag(cleanWord, minDistance <= 4 ? closestOriginal : undefined);
  }

  // 3b. Numbers / formulas: any numeric token introduced or changed by cleanup.
  for (const cleanNum of new Set(cleanedTokens.filter(hasDigit))) {
    if (originalNumericSet.has(cleanNum)) continue;
    let closestOriginal: string | undefined;
    let minDistance = Infinity;
    for (const orig of originalNumericSet) {
      const dist = levenshteinDistance(cleanNum, orig);
      if (dist < minDistance) {
        minDistance = dist;
        closestOriginal = orig;
      }
    }
    pushAlteredFlag(cleanNum, closestOriginal);
  }

  // 3c. Numbers / formulas from the handwriting that are missing from the cleaned text
  // (dropped or rounded). These have no position in the markdown (charIndex -1).
  for (const origNum of originalNumericSet) {
    if (cleanedTokenSet.has(origNum)) continue;
    pushAlteredFlag(origNum, origNum);
  }

  return {
    flags,
    finalContent: cleanedMarkdown,
    flaggedCount: flags.length,
  };
}
