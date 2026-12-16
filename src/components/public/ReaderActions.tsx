'use client';

import { useState } from 'react';

/** "Share notebook" (native share sheet, else copy link) and "Print / PDF". */
export function ReaderActions({ path, title, shareLabel }: { path: string; title: string; shareLabel: string }) {
  const [status, setStatus] = useState('');

  async function share() {
    const url = `${window.location.origin}${path}`;
    try {
      if (navigator.share) {
        await navigator.share({ title, url });
        return;
      }
      await navigator.clipboard.writeText(url);
      setStatus('Link copied');
    } catch (err) {
      // Closing the share sheet is not an error worth showing.
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setStatus('Couldn’t share. Copy the address bar instead.');
    }
    window.setTimeout(() => setStatus(''), 2500);
  }

  return (
    <div className="no-print flex flex-col items-center gap-2">
      <div className="flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
        <button
          type="button"
          onClick={share}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-[10px] bg-[var(--primary)] px-5 text-[15px] font-medium text-[var(--on-primary)] transition-colors hover:bg-[var(--primary-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)]"
        >
          <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M8.684 13.342C8.886 12.938 9 12.482 9 12s-.114-.938-.316-1.342m0 2.684a3 3 0 1 1 0-2.684m0 2.684 6.632 3.316m-6.632-6 6.632-3.316m0 0a3 3 0 1 0 5.367-2.684 3 3 0 0 0-5.367 2.684zm0 9.316a3 3 0 1 0 5.368 2.684 3 3 0 0 0-5.368-2.684z" />
          </svg>
          {shareLabel}
        </button>
        <button
          type="button"
          onClick={() => window.print()}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-[10px] border border-[var(--border-rule)] bg-[var(--surface)] px-5 text-[15px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-container)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)]"
        >
          <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M17 17h2a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h2m2 4h6a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2H9a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2zm8-12V5a2 2 0 0 0-2-2H9a2 2 0 0 0-2 2v4" />
          </svg>
          Print / PDF
        </button>
      </div>
      <p role="status" aria-live="polite" className="min-h-5 text-[13px] text-[var(--text-secondary)]">
        {status}
      </p>
    </div>
  );
}
