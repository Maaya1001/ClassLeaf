import Link from 'next/link';

export default function PublicNotebookNotFound() {
  return (
    <main className="mx-auto flex w-full max-w-[680px] flex-1 flex-col items-center justify-center gap-4 px-5 py-24 text-center">
      <p className="text-[13px] font-semibold tracking-[0.04em] text-[var(--text-secondary)] uppercase">404</p>
      <h1 className="font-serif text-[28px] leading-9 font-semibold text-[var(--text-primary)]">
        This notebook isn’t available
      </h1>
      <p className="max-w-md text-[15px] leading-[22px] text-[var(--text-secondary)]">
        The link may be mistyped, or its notes haven’t been published yet. If someone shared it with you, ask them to check
        the address.
      </p>
      <Link
        href="/"
        className="mt-2 inline-flex min-h-11 items-center rounded-[10px] border border-[var(--border-rule)] bg-[var(--surface)] px-5 text-[15px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-container)]"
      >
        Go to ClassLeaf
      </Link>
    </main>
  );
}
