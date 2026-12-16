import Link from 'next/link';
import { ReaderThemeSwitch } from '@/components/public/ReaderThemeSwitch';
import { ReaderActions } from '@/components/public/ReaderActions';
import { formatShortDate } from '@/components/public/format';

function LeafMark() {
  return (
    <svg aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253"
      />
    </svg>
  );
}

/** Top bar: "ClassLeaf Public" and the Light/Dark switch. */
export function ReaderTopBar() {
  return (
    <div className="no-print flex items-center justify-between gap-3">
      <Link
        href="/"
        className="inline-flex min-h-11 items-center gap-2 rounded-lg text-[var(--primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)]"
      >
        <LeafMark />
        <span className="font-serif text-[17px] font-semibold text-[var(--text-primary)]">
          ClassLeaf <span className="font-sans text-[13px] font-medium text-[var(--text-secondary)]">Public</span>
        </span>
      </Link>
      <ReaderThemeSwitch />
    </div>
  );
}

/** Notebook title plus "Curated by @alice • Updated Dec 7". */
export function NotebookContext({
  username,
  title,
  lastUpdated,
  noteCount,
  as: Tag = 'p',
  href,
}: {
  username: string;
  title: string;
  lastUpdated: string;
  noteCount: number;
  as?: 'h1' | 'p';
  href?: string;
}) {
  const heading =
    Tag === 'h1'
      ? 'font-serif text-[28px] leading-9 font-semibold tracking-[-0.01em] sm:text-[36px] sm:leading-[44px]'
      : 'font-serif text-[18px] leading-[26px] font-semibold';
  return (
    <div className="flex flex-col gap-1.5">
      <Tag className={`${heading} text-[var(--text-primary)]`}>
        {href ? (
          <Link href={href} className="rounded hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)]">
            {title}
          </Link>
        ) : (
          title
        )}
      </Tag>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-[var(--text-secondary)]">
        <span>
          Curated by <span className="font-medium text-[var(--text-primary)]">@{username}</span>
        </span>
        <span aria-hidden="true">•</span>
        <span>
          Updated <time dateTime={lastUpdated}>{formatShortDate(lastUpdated)}</time>
        </span>
        <span aria-hidden="true">•</span>
        <span>
          {noteCount} {noteCount === 1 ? 'note' : 'notes'}
        </span>
      </p>
    </div>
  );
}

export function ReaderFooter({ sharePath, shareTitle, shareLabel }: { sharePath: string; shareTitle: string; shareLabel: string }) {
  return (
    <footer className="mt-12 flex flex-col items-center gap-5 border-t border-[var(--border-rule)] pt-8 text-center">
      <ReaderActions path={sharePath} title={shareTitle} shareLabel={shareLabel} />
      <p className="text-[13px] text-[var(--text-secondary)]">
        Made with{' '}
        <Link href="/" className="font-medium text-[var(--primary)] underline-offset-4 hover:underline">
          ClassLeaf
        </Link>
      </p>
      <p className="text-[12px] text-[var(--text-secondary)]">No ads • Distraction-free public reader</p>
    </footer>
  );
}
