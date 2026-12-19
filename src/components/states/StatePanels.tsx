import Link from 'next/link';
import type { ReactNode } from 'react';

/** Shared full-page message used by 404 and error screens. */
export function MessagePanel({
  eyebrow,
  title,
  body,
  actions,
}: {
  eyebrow: string;
  title: string;
  body: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <main className="mx-auto flex min-h-[70vh] w-full max-w-[680px] flex-1 flex-col items-center justify-center gap-4 px-5 py-24 text-center">
      <p className="text-[13px] font-semibold tracking-[0.04em] text-[var(--text-secondary)] uppercase">{eyebrow}</p>
      <h1 className="font-serif text-[28px] leading-9 font-semibold text-[var(--text-primary)]">{title}</h1>
      <div className="max-w-md text-[15px] leading-[22px] text-[var(--text-secondary)]">{body}</div>
      {actions ? <div className="mt-2 flex flex-wrap items-center justify-center gap-3">{actions}</div> : null}
    </main>
  );
}

export const secondaryButtonClass =
  'inline-flex min-h-11 items-center rounded-[10px] border border-[var(--border-rule)] bg-[var(--surface)] px-5 text-[15px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-container)]';

export const primaryButtonClass =
  'inline-flex min-h-11 items-center rounded-[10px] bg-[var(--primary-container)] px-5 text-[15px] font-medium text-white hover:bg-[var(--primary-hover)]';

export function HomeLink({ href = '/', children = 'Go to ClassLeaf' }: { href?: string; children?: ReactNode }) {
  return (
    <Link href={href} className={secondaryButtonClass}>
      {children}
    </Link>
  );
}

/** Grey placeholder block for loading skeletons. */
export function Bone({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse rounded-lg bg-[var(--surface-container-high)] ${className}`} />;
}

/** Skeleton for dashboard-style pages: header bar, title, and a grid of cards. */
export function DashboardSkeleton({ label, cards = 3 }: { label: string; cards?: number }) {
  return (
    <div className="min-h-screen bg-[var(--canvas)]" role="status" aria-live="polite">
      <span className="sr-only">{label}</span>
      <div className="h-16 border-b border-[var(--border-rule)] bg-[var(--surface)]" />
      <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:px-8">
        <Bone className="h-8 w-56" />
        <Bone className="mt-3 h-4 w-80 max-w-full" />
        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: cards }, (_, i) => (
            <div key={i} className="rounded-2xl border border-[var(--border-rule)] bg-[var(--surface)] p-5">
              <Bone className="h-5 w-2/3" />
              <Bone className="mt-3 h-3 w-1/2" />
              <Bone className="mt-6 h-9 w-full" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Skeleton for the review and reader pages: one wide column of text lines. */
export function DocumentSkeleton({ label }: { label: string }) {
  return (
    <div className="min-h-screen bg-[var(--canvas)]" role="status" aria-live="polite">
      <span className="sr-only">{label}</span>
      <div className="h-16 border-b border-[var(--border-rule)] bg-[var(--surface)]" />
      <div className="mx-auto max-w-[720px] px-5 py-10">
        <Bone className="h-4 w-32" />
        <Bone className="mt-4 h-9 w-3/4" />
        <div className="mt-8 space-y-3">
          {['w-full', 'w-11/12', 'w-full', 'w-4/5', 'w-full', 'w-2/3'].map((w, i) => (
            <Bone key={i} className={`h-4 ${w}`} />
          ))}
        </div>
      </div>
    </div>
  );
}
