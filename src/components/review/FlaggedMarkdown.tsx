'use client';

import { memo, useMemo } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeSanitize from 'rehype-sanitize';
import rehypeKatex from 'rehype-katex';
import {
  FLAG_BLOCK_PROP,
  FLAG_OFFSET_PROP,
  FLAG_WORD_PROP,
  remarkFlagMarkers,
} from '@/lib/review/remarkFlagMarkers';
import { katexOptions, noteSanitizeSchema } from '@/lib/review/markdownConfig';
import { prepareMath } from '@/lib/review/math';
import { figureIdFromSrc, figureSrc } from '@/lib/figures/markdown';

// Sanitize schema and KaTeX options are shared with the public pages.
export { noteSanitizeSchema };

interface FlaggedMarkdownProps {
  content: string;
  /** Offset of the flag whose popover is open, for the active style. */
  activeOffset?: number | null;
  /** Omit to render flags as plain highlights (read-only). */
  onFlagClick?: (offset: number, word: string, target: HTMLElement) => void;
  /** Shows a "Remove figure" button on each cropped diagram. */
  onFigureRemove?: (figureId: string) => void;
  /** Shows a "Turn" button (a quarter turn clockwise) on each cropped diagram. */
  onFigureRotate?: (figureId: string, direction: 'left' | 'right') => void;
  /** Bumped after a turn so the browser loads the new image. */
  figureVersions?: Record<string, number>;
  /** Figures being turned right now (button disabled). */
  busyFigures?: ReadonlySet<string>;
}

const markClass =
  'bg-[var(--status-flagged-bg)] text-[var(--status-flagged-text)] px-1 py-0.5 rounded font-medium underline decoration-[var(--status-flagged-border)] decoration-2 underline-offset-4';

function FlaggedMarkdownImpl({
  content,
  activeOffset = null,
  onFlagClick,
  onFigureRemove,
  onFigureRotate,
  figureVersions,
  busyFigures,
}: FlaggedMarkdownProps) {
  // Math-ready text plus a map back to stored offsets, so flags stay clickable.
  const prepared = useMemo(() => prepareMath(content), [content]);
  const remarkPlugins = useMemo(
    () => [remarkGfm, remarkMath, [remarkFlagMarkers, { source: prepared.text, toOriginal: prepared.toOriginal }]] as never,
    [prepared]
  );

  const components = useMemo<Components>(
    () => ({
      mark({ node, children }) {
        const props = node?.properties ?? {};
        const offset = Number(props[FLAG_OFFSET_PROP]);
        const word = String(props[FLAG_WORD_PROP] ?? '');
        const block = Number(props[FLAG_BLOCK_PROP]) === 1;
        const shape = block ? 'block w-full text-left overflow-x-auto' : 'inline';
        if (!onFlagClick || !Number.isInteger(offset) || offset < 0) {
          return <mark className={`${markClass} ${shape}`}>{children}</mark>;
        }
        const active = activeOffset === offset;
        return (
          <button
            type="button"
            data-flag-offset={offset}
            aria-label={`Check flagged word: ${word}`}
            aria-haspopup="dialog"
            aria-expanded={active}
            onClick={(e) => onFlagClick(offset, word.split(', ')[0], e.currentTarget)}
            className={`${markClass} ${shape} cursor-pointer font-serif text-[inherit] leading-[inherit] transition-colors hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)] ${
              active ? 'ring-2 ring-[var(--status-flagged-border)]' : ''
            }`}
          >
            {children}
          </button>
        );
      },
      a({ href, children }) {
        return (
          <a href={href} target="_blank" rel="noopener noreferrer nofollow">
            {children}
          </a>
        );
      },
      img({ src, alt }) {
        const figureId = figureIdFromSrc(src);
        if (figureId) {
          // A diagram cropped from the page photo; the route checks access.
          return (
            <span className="note-figure">
              {/* eslint-disable-next-line @next/next/no-img-element -- served via a redirect to a signed URL */}
              <img
                src={figureVersions?.[figureId] ? `${figureSrc(figureId)}?v=${figureVersions[figureId]}` : figureSrc(figureId)}
                alt={alt || 'Diagram'}
                loading="lazy"
                decoding="async"
              />
              <span className="note-figure-caption">
                {alt}
                {onFigureRotate &&
                  (busyFigures?.has(figureId) ? (
                    <span className="ml-2 text-[12px]" role="status">
                      Turning…
                    </span>
                  ) : (
                    (['left', 'right'] as const).map((dir) => (
                      <button
                        key={dir}
                        type="button"
                        onClick={() => onFigureRotate(figureId, dir)}
                        aria-label={dir === 'left' ? 'Turn figure counter-clockwise' : 'Turn figure clockwise'}
                        title={dir === 'left' ? 'Turn left' : 'Turn right'}
                        className="ml-2 inline-flex min-h-8 min-w-8 items-center justify-center rounded px-1.5 py-0.5 text-[15px] font-medium text-[var(--primary)] hover:bg-[var(--surface-container-low)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)]"
                      >
                        {dir === 'left' ? '↺' : '↻'}
                      </button>
                    ))
                  ))}
                {onFigureRemove && (
                  <button
                    type="button"
                    onClick={() => onFigureRemove(figureId)}
                    className="ml-2 rounded px-1.5 py-0.5 text-[12px] font-medium text-[var(--primary)] underline underline-offset-2 hover:bg-[var(--surface-container-low)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)]"
                  >
                    Remove figure
                  </button>
                )}
              </span>
            </span>
          );
        }
        // Notes never embed remote images; show the alt text instead.
        return <span className="text-[var(--text-secondary)] italic">{alt ? `[image: ${alt}]` : '[image]'}</span>;
      },
    }),
    [activeOffset, onFlagClick, onFigureRemove, onFigureRotate, figureVersions, busyFigures]
  );

  return (
    <div className="note-prose">
      <Markdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={[[rehypeSanitize, noteSanitizeSchema], [rehypeKatex, katexOptions]]}
        components={components}
      >
        {prepared.text}
      </Markdown>
    </div>
  );
}

export const FlaggedMarkdown = memo(FlaggedMarkdownImpl);
