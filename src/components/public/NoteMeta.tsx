import { formatDate } from '@/components/public/format';

/** "● Published Dec 7, 2026   ⏱ 5 min read" */
export function NoteMeta({ publishedAt, readMinutes }: { publishedAt: string | null; readMinutes: number }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-[13px]">
      {publishedAt && (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--status-published-border)] bg-[var(--status-published-bg)] px-2.5 py-0.5 font-medium text-[var(--status-published-text)]">
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />
          Published <time dateTime={publishedAt}>{formatDate(publishedAt)}</time>
        </span>
      )}
      <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
        <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 1 1-18 0 9 9 0 0 1 18 0z" />
        </svg>
        {readMinutes} min read
      </span>
    </div>
  );
}
