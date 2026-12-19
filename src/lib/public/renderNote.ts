import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkRehype from 'remark-rehype';
import rehypeSanitize from 'rehype-sanitize';
import rehypeKatex from 'rehype-katex';
import { toHtml } from 'hast-util-to-html';
import type { Element, ElementContent, Root, RootContent } from 'hast';
import { prepareMath } from '@/lib/review/math';
import { katexOptions, noteSanitizeSchema } from '@/lib/review/markdownConfig';
import { figureIdFromSrc, figureSrc } from '@/lib/figures/markdown';

/**
 * Renders a published note to an HTML string for the public pages.
 *
 * Same pipeline and sanitizing as the review page (react-markdown there):
 * raw HTML in the markdown is dropped (remark-rehype without
 * allowDangerousHtml), rehype-sanitize applies the shared allowlist, and KaTeX
 * runs afterwards with trust off. Then a few read-only tweaks (heading levels,
 * safe link targets, no remote images).
 *
 * Why a string: as React elements, a math-heavy note is thousands of nodes
 * (KaTeX) that the browser must hydrate one by one; as one HTML block it is
 * free to hydrate. Mobile Lighthouse blocking time dropped accordingly.
 */

const HEADING = /^h([1-6])$/;

function tweak(nodes: (RootContent | ElementContent)[], headingShift: number): void {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.type !== 'element') continue;
    const el = node as Element;

    const heading = HEADING.exec(el.tagName);
    if (heading) el.tagName = `h${Math.min(Number(heading[1]) + headingShift, 6)}`;

    if (el.tagName === 'a') {
      el.properties = { ...el.properties, target: '_blank', rel: ['noopener', 'noreferrer', 'nofollow', 'ugc'] };
    }

    if (el.tagName === 'img') {
      const alt = typeof el.properties?.alt === 'string' ? el.properties.alt : '';
      // Our own cropped diagrams (exactly /api/figure/<uuid>) are shown; that route
      // only serves figures of published notes to the public.
      const figureId = figureIdFromSrc(el.properties?.src);
      if (figureId) {
        nodes[i] = {
          type: 'element',
          tagName: 'span',
          properties: { className: ['note-figure'] },
          children: [
            {
              type: 'element',
              tagName: 'span',
              properties: { className: ['note-figure-frame'] },
              children: [
                {
                  type: 'element',
                  tagName: 'img',
                  properties: { src: figureSrc(figureId), alt: alt || 'Diagram', loading: 'lazy', decoding: 'async' },
                  children: [],
                },
              ],
            },
            {
              type: 'element',
              tagName: 'span',
              properties: { className: ['note-figure-caption'] },
              children: [
                ...(alt ? [{ type: 'text' as const, value: alt }] : []),
                // Readers can turn a sideways diagram in their own view (FigureTurns). Not saved.
                ...(['left', 'right'] as const).map((dir) => ({
                  type: 'element' as const,
                  tagName: 'button',
                  properties: {
                    type: 'button',
                    className: ['note-figure-turn', 'no-print'],
                    dataTurn: dir,
                    ariaLabel: dir === 'left' ? 'Turn diagram counter-clockwise' : 'Turn diagram clockwise',
                    title: dir === 'left' ? 'Turn left' : 'Turn right',
                  },
                  children: [{ type: 'text' as const, value: dir === 'left' ? '↺' : '↻' }],
                })),
              ],
            },
          ],
        };
        continue;
      }
      // Notes never embed remote images; show the alt text instead.
      nodes[i] = {
        type: 'element',
        tagName: 'span',
        properties: { className: ['note-image-alt'] },
        children: [{ type: 'text', value: alt ? `[image: ${alt}]` : '[image]' }],
      };
      continue;
    }

    if (el.children) tweak(el.children, headingShift);
  }
}

export function renderNoteHtml(content: string, headingShift: number): string {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkRehype)
    .use(rehypeSanitize, noteSanitizeSchema)
    .use(rehypeKatex, katexOptions);

  const tree = processor.runSync(processor.parse(prepareMath(content).text)) as Root;
  tweak(tree.children, headingShift);
  return toHtml(tree);
}
