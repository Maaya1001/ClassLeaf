import { ExtractedLine } from '@/lib/pipeline/extract';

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
    const rawMatch = match[0];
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

  // 3. Compare extracted words with cleaned markdown words to detect significant alteration
  // Tokenize original extracted lines
  const rawOriginalWords = extractedLines
    .flatMap((l) => l.text.split(/\s+/))
    .map(cleanWordToken)
    .filter((w) => w.length > 2);

  const rawCleanedWords = cleanedMarkdown
    .split(/\s+/)
    .map(cleanWordToken)
    .filter((w) => w.length > 2);

  // If the clean step substituted or drastically altered words (Levenshtein > 2 on non-short words)
  const originalWordSet = new Set(rawOriginalWords);

  for (const cleanWord of rawCleanedWords) {
    // If word exists in original, it wasn't altered
    if (originalWordSet.has(cleanWord)) continue;

    // Check if it's a minor spelling correction (Levenshtein distance <= 1)
    let isMinorCorrection = false;
    let closestOriginal = '';
    let minDistance = 999;

    for (const orig of originalWordSet) {
      // Fast length filter
      if (Math.abs(orig.length - cleanWord.length) > 2) continue;

      const dist = levenshteinDistance(cleanWord, orig);
      if (dist < minDistance) {
        minDistance = dist;
        closestOriginal = orig;
      }
      if (dist <= 1) {
        isMinorCorrection = true;
        break;
      }
    }

    // If it was modified beyond a single-char typo (e.g. word substitution)
    if (!isMinorCorrection && minDistance >= 2 && minDistance <= 4 && closestOriginal) {
      // Find its position in the markdown
      const wordPos = cleanedMarkdown.toLowerCase().indexOf(cleanWord);
      if (wordPos !== -1) {
        const flagKey = `${cleanWord}-${wordPos}`;
        if (!seenFlagKeys.has(flagKey)) {
          seenFlagKeys.add(flagKey);
          flags.push({
            word: cleanWord,
            originalWord: closestOriginal,
            reason: 'model_altered',
            position: {
              charIndex: wordPos,
              lineIndex: cleanedMarkdown.substring(0, wordPos).split('\n').length - 1,
            },
          });
        }
      }
    }
  }

  return {
    flags,
    finalContent: cleanedMarkdown,
    flaggedCount: flags.length,
  };
}
