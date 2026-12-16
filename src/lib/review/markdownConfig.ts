import { defaultSchema, type Options as SanitizeSchema } from 'rehype-sanitize';
import { FLAG_BLOCK_PROP, FLAG_MARK_TAG, FLAG_OFFSET_PROP, FLAG_WORD_PROP } from '@/lib/review/remarkFlagMarkers';

/**
 * Shared by the review page (FlaggedMarkdown, client) and the public pages
 * (NoteMarkdown, server), so both render a note identically and safely.
 *
 * react-markdown never renders raw HTML from the content, and rehype-sanitize
 * (GitHub's allowlist, plus our <mark> flags and remark-math's classes) strips
 * anything unexpected such as javascript: links or event handlers. KaTeX runs
 * after sanitizing, on formula text only, with trust off, so \href, \url and
 * HTML extensions in a formula are not honoured.
 */
export const noteSanitizeSchema: SanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), FLAG_MARK_TAG],
  attributes: {
    ...defaultSchema.attributes,
    code: [['className', /^language-./, 'math-inline', 'math-display']],
    [FLAG_MARK_TAG]: [FLAG_OFFSET_PROP, FLAG_WORD_PROP, FLAG_BLOCK_PROP],
  },
};

export const katexOptions = {
  trust: false,
  strict: 'ignore',
  throwOnError: false,
  maxExpand: 500,
  maxSize: 20,
} as const;
