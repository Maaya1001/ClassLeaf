/**
 * Turns markdown + LaTeX into the plain words a reader sees, so the accuracy
 * score compares handwriting, not formatting. Applied to BOTH the expected text
 * and the AI output.
 *
 * Removed: code-fence language tags (```cpp), LaTeX command names (\text,
 * \rightarrow, \mid, \downarrow, \quad…), heading/list/table/quote markers and
 * leading "1." / "(ii)" list numbers. Kept: every word and number on the page.
 */
export function normalizeForScoring(text: string): string {
  return (
    text
      .replace(/\r/g, '')
      // diagram figures (Phase 7) are pictures, not transcription
      .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, ' ')
      .replace(/\[\[figure:\s*\d+\s*\]\]/gi, ' ')
      // flag markers count as the word they flag
      .replace(/\[\?([^?\n]+?)\?\]/g, '$1')
      // ```cpp → ```
      .replace(/^([ \t]*)(```|~~~)[^\n]*$/gm, '$1')
      // \text{First} → First (also \mathrm, \texttt, \mathbf, \operatorname)
      .replace(/\\(?:text|mathrm|texttt|mathbf|mathit|operatorname)\s*\{([^{}]*)\}/g, ' $1 ')
      // epsilon spelled out → ε (dropped by the tokenizer, like the handwritten ε)
      .replace(/\\(?:var)?epsilon\b/g, 'ε')
      // any other LaTeX command name: \rightarrow, \mid, \cup, \downarrow, \quad, \{ …
      .replace(/\\[a-zA-Z]+/g, ' ')
      .replace(/\\./g, ' ')
      // leading markdown markers: headings, quotes, bullets, numbered items
      .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*)+/gm, '')
      .replace(/^[ \t]*(?:[-*+•][ \t]+)/gm, '')
      .replace(/^[ \t]*(?:\d+[.)]|\((?:[ivx]+|\d+)\))[ \t]+/gim, '')
      // table rule rows like | :--- | --- |
      .replace(/^[ \t]*\|?[ \t:]*-{3,}[ \t:|-]*$/gm, '')
  );
}

export function tokenizeForScoring(text: string): string[] {
  return normalizeForScoring(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}
