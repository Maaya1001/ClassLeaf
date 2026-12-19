'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  busyLabel?: string;
  tone?: 'primary' | 'danger';
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  busyLabel,
  tone = 'primary',
  busy = false,
  error = null,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-xs p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-[var(--surface)] border border-[var(--border-rule)] rounded-2xl p-6 max-w-md w-full shadow-lg flex flex-col gap-4"
      >
        <h3 id={titleId} className="font-serif font-semibold text-[20px] text-[var(--text-primary)]">
          {title}
        </h3>
        <div className="text-[14px] text-[var(--text-secondary)] leading-relaxed flex flex-col gap-3">{children}</div>

        {error && (
          <p role="alert" className="p-3 rounded-lg bg-[var(--error-container)] text-[var(--on-error-container)] text-[13px]">
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-3 pt-1">
          <button
            ref={cancelRef}
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="h-10 px-4 rounded-xl border border-[var(--border-rule)] bg-[var(--surface)] hover:bg-[var(--surface-container)] text-[var(--text-primary)] text-[14px] font-medium transition-colors cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`h-10 px-4 rounded-xl text-[14px] font-medium transition-opacity cursor-pointer disabled:opacity-50 hover:opacity-90 ${
              tone === 'danger' ? 'bg-[var(--error)] text-[var(--on-error)]' : 'bg-[var(--primary)] text-[var(--on-primary)]'
            }`}
          >
            {busy ? busyLabel ?? confirmLabel : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
