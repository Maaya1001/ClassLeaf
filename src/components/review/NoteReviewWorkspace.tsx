'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ThemeToggle } from '@/components/theme/ThemeToggle';
import { FlaggedMarkdown } from '@/components/review/FlaggedMarkdown';
import { ConfirmDialog } from '@/components/review/ConfirmDialog';
import {
  findMarkers,
  formatFlagCounter,
  keepMarker,
  replaceMarker,
  stripAllMarkers,
} from '@/lib/review/markers';
import { MAX_NOTE_TITLE_LENGTH } from '@/lib/validations/note';
import { removeFigure } from '@/lib/figures/markdown';
import {
  deleteNoteAction,
  publishNoteAction,
  saveNoteAction,
  unpublishNoteAction,
} from '@/app/dashboard/[notebook]/[note]/actions';

export interface ReviewPhoto {
  id: string;
  page: number;
  url: string | null;
}

interface NoteReviewWorkspaceProps {
  noteId: string;
  notebookSlug: string;
  notebookTitle: string;
  username: string | null;
  initialTitle: string;
  initialContent: string;
  initialStatus: 'draft' | 'published';
  createdAt: string;
  photos: ReviewPhoto[];
  failedPages: number[];
}

type Dialog = 'publish' | 'unpublish' | 'delete' | null;

interface OpenFlag {
  offset: number;
  word: string;
  top: number;
  left: number;
}

const POPOVER_WIDTH = 288;
const GENERIC_ERROR = 'Something went wrong. Please check your connection and try again.';

/* ------------------------------------------------------------------ icons -- */
function Icon({ d, className = 'w-4 h-4' }: { d: string; className?: string }) {
  return (
    <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.8} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
}
const ICONS = {
  back: 'M10 19l-7-7m0 0l7-7m-7 7h18',
  flag: 'M3 21V4m0 0h13l-2 4 2 4H3',
  text: 'M4 6h16M4 12h16M4 18h10',
  photo:
    'M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z',
  save: 'M17 21v-8H7v8M7 3v5h8M5 3h11l5 5v11a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2z',
  publish: 'M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12',
  unpublish: 'M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4',
  check: 'M5 13l4 4L19 7',
  edit: 'M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z',
  copy: 'M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z',
  close: 'M6 18L18 6M6 6l12 12',
  verified: 'M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z',
  info: 'M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z',
  trash:
    'M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16',
  calendar: 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z',
  scan: 'M4 7V5a1 1 0 011-1h2m10 0h2a1 1 0 011 1v2m0 10v2a1 1 0 01-1 1h-2M7 20H5a1 1 0 01-1-1v-2m4-5h8',
  open: 'M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14',
};

/* ---------------------------------------------------------------- helpers -- */
const subscribeNoop = () => () => {};

function useOrigin(): string {
  return useSyncExternalStore(
    subscribeNoop,
    () => window.location.origin,
    () => ''
  );
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return iso;
  }
}

function joinPages(pages: number[]): string {
  if (pages.length === 1) return `Page ${pages[0]} couldn't be read and was skipped.`;
  return `Pages ${pages.slice(0, -1).join(', ')} and ${pages[pages.length - 1]} couldn't be read and were skipped.`;
}

/** Unique flagged words with how often each appears, for the publish confirmation. */
function summarizeWords(words: string[]): { word: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  return [...counts.entries()].map(([word, count]) => ({ word, count }));
}

/* ------------------------------------------------------------- component -- */
export function NoteReviewWorkspace({
  noteId,
  notebookSlug,
  notebookTitle,
  username,
  initialTitle,
  initialContent,
  initialStatus,
  createdAt,
  photos,
  failedPages,
}: NoteReviewWorkspaceProps) {
  const router = useRouter();
  const origin = useOrigin();
  const [isPending, startTransition] = useTransition();

  const [title, setTitle] = useState(initialTitle);
  const [content, setContent] = useState(initialContent);
  const [saved, setSaved] = useState({ title: initialTitle, content: initialContent });
  const [status, setStatus] = useState<'draft' | 'published'>(initialStatus);

  const [textMode, setTextMode] = useState<'review' | 'edit'>('review');
  const [mobileView, setMobileView] = useState<'text' | 'photo'>('text');
  const [openFlag, setOpenFlag] = useState<OpenFlag | null>(null);
  const [editingWord, setEditingWord] = useState<string | null>(null);

  const [dialog, setDialog] = useState<Dialog>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [unresolvedOverride, setUnresolvedOverride] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [justPublished, setJustPublished] = useState(false);
  const [copied, setCopied] = useState(false);

  const sheetRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const markers = useMemo(() => findMarkers(content), [content]);
  const flagCount = markers.length;
  const isDirty = title !== saved.title || content !== saved.content;
  const isPublished = status === 'published';
  const notebookPath = `/dashboard/${notebookSlug}`;
  const publicPath = username ? `/${username}/${notebookSlug}` : null;
  const publicUrl = publicPath ? `${origin}${publicPath}` : null;

  /* ------------------------------------------------ unsaved-changes guard -- */
  const dirtyRef = useRef(isDirty);
  useEffect(() => {
    dirtyRef.current = isDirty;
  }, [isDirty]);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    // In-app links (Next <Link>) don't fire beforeunload; catch them first.
    const onClickCapture = (e: MouseEvent) => {
      if (!dirtyRef.current || e.defaultPrevented || e.button !== 0) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const anchor = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return;
      const url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      if (!window.confirm('You have unsaved changes to this note. Leave without saving?')) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClickCapture, true);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClickCapture, true);
    };
  }, []);

  /* ----------------------------------------------------------------- toast -- */
  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2400);
  }, []);
  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
  }, []);

  /* --------------------------------------------------------- flag popover -- */
  const closeFlag = useCallback(() => {
    setOpenFlag(null);
    setEditingWord(null);
  }, []);

  const handleFlagClick = useCallback((offset: number, word: string, target: HTMLElement) => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    const sheetRect = sheet.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    const maxLeft = Math.max(8, sheetRect.width - POPOVER_WIDTH - 8);
    const left = Math.min(Math.max(8, rect.left - sheetRect.left + rect.width / 2 - POPOVER_WIDTH / 2), maxLeft);
    setOpenFlag((current) =>
      current?.offset === offset ? null : { offset, word, top: rect.bottom - sheetRect.top + 8, left }
    );
    setEditingWord(null);
  }, []);

  useEffect(() => {
    if (!openFlag) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (popoverRef.current?.contains(t as Node)) return;
      if (t?.closest?.('[data-flag-offset]')) return;
      closeFlag();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeFlag();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [openFlag, closeFlag]);

  useEffect(() => {
    if (editingWord !== null) editInputRef.current?.focus();
  }, [editingWord !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  const keepFlag = () => {
    if (!openFlag) return;
    const next = keepMarker(content, openFlag.offset);
    if (next !== null) {
      setContent(next);
      showToast(`Kept “${openFlag.word}”`);
    }
    closeFlag();
  };

  const applyEdit = () => {
    if (!openFlag || editingWord === null) return;
    const next = replaceMarker(content, openFlag.offset, editingWord);
    if (next === null) {
      editInputRef.current?.focus();
      return;
    }
    setContent(next);
    showToast(`Changed to “${editingWord.trim()}”`);
    closeFlag();
  };

  const [figureVersions, setFigureVersions] = useState<Record<string, number>>({});
  const [busyFigures, setBusyFigures] = useState<ReadonlySet<string>>(new Set());
  const handleFigureRotate = useCallback(
    async (figureId: string, direction: 'left' | 'right') => {
      setBusyFigures((s) => new Set(s).add(figureId));
      try {
        const res = await fetch(`/api/figure/${figureId}/rotate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ direction }),
        });
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
          showToast(body.error ?? 'Couldn’t turn the figure. Please try again.');
          return;
        }
        setFigureVersions((v) => ({ ...v, [figureId]: (v[figureId] ?? 0) + 1 }));
        showToast('Figure turned.');
      } catch {
        showToast('Couldn’t turn the figure. Check your connection and try again.');
      } finally {
        setBusyFigures((s) => {
          const next = new Set(s);
          next.delete(figureId);
          return next;
        });
      }
    },
    [showToast]
  );

  const handleFigureRemove = useCallback(
    (figureId: string) => {
      setContent((current) => removeFigure(current, figureId));
      showToast('Figure removed. Save the draft to keep this change.');
    },
    [showToast]
  );

  const resolveAll = () => {
    if (flagCount === 0) return;
    setContent(stripAllMarkers(content));
    closeFlag();
    showToast(`Kept all ${flagCount} flagged ${flagCount === 1 ? 'word' : 'words'}`);
  };

  /* --------------------------------------------------------------- actions -- */
  const applySavedNote = (note: { title: string; content: string; status: 'draft' | 'published' }) => {
    setTitle(note.title);
    setContent(note.content);
    setSaved({ title: note.title, content: note.content });
    setStatus(note.status);
  };

  const save = () => {
    if (!isDirty || isPending) return;
    setError(null);
    startTransition(async () => {
      try {
        const result = await saveNoteAction({ noteId, title, content });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        applySavedNote(result.note);
        showToast(isPublished ? 'Changes saved and published' : 'Draft saved');
      } catch {
        setError(GENERIC_ERROR);
      }
    });
  };

  const publish = (confirmUnresolved: boolean) => {
    setError(null);
    setDialogError(null);
    startTransition(async () => {
      try {
        const result = await publishNoteAction({ noteId, title, content, confirmUnresolved });
        if (!result.ok) {
          if (result.code === 'needs_confirmation') {
            setUnresolvedOverride(result.unresolved);
            setDialog('publish');
            return;
          }
          if (dialog) setDialogError(result.error);
          else setError(result.error);
          return;
        }
        applySavedNote(result.note);
        setDialog(null);
        setUnresolvedOverride(null);
        setJustPublished(true);
        closeFlag();
        showToast('Note published');
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } catch {
        if (dialog) setDialogError(GENERIC_ERROR);
        else setError(GENERIC_ERROR);
      }
    });
  };

  const requestPublish = () => {
    if (isPending) return;
    if (!title.trim()) {
      setError('Note title is required');
      return;
    }
    if (flagCount > 0) {
      setUnresolvedOverride(null);
      setDialogError(null);
      setDialog('publish');
      return;
    }
    publish(false);
  };

  const unpublish = () => {
    setDialogError(null);
    startTransition(async () => {
      try {
        const result = await unpublishNoteAction({ noteId });
        if (!result.ok) {
          setDialogError(result.error);
          return;
        }
        setStatus(result.note.status);
        setJustPublished(false);
        setDialog(null);
        showToast('Note moved back to drafts');
      } catch {
        setDialogError(GENERIC_ERROR);
      }
    });
  };

  const remove = () => {
    setDialogError(null);
    startTransition(async () => {
      try {
        const result = await deleteNoteAction({ noteId });
        if (!result.ok) {
          setDialogError(result.error);
          return;
        }
        dirtyRef.current = false;
        router.replace(notebookPath);
      } catch {
        setDialogError(GENERIC_ERROR);
      }
    });
  };

  const copyLink = async () => {
    if (!publicUrl) return;
    try {
      await navigator.clipboard.writeText(publicUrl);
    } catch {
      // Clipboard API unavailable (e.g. http on a LAN IP): fall back to a hidden textarea.
      const area = document.createElement('textarea');
      area.value = publicUrl;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    setCopied(true);
    showToast('Link copied');
    setTimeout(() => setCopied(false), 2500);
  };

  // Ctrl/Cmd+S saves.
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveRef.current();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const unresolvedSummary = summarizeWords(unresolvedOverride ?? markers.map((m) => m.word));
  const unresolvedTotal = unresolvedOverride?.length ?? flagCount;

  /* ---------------------------------------------------------------- render -- */
  const photosPanel: ReactNode = (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Original photos ({photos.length})
        </span>
        <span className="text-[11px] text-[var(--text-secondary)]">Only you can see these</span>
      </div>
      {photos.length === 0 && (
        <p className="text-[13px] text-[var(--text-secondary)] bg-[var(--surface-container-low)] rounded-xl p-4">
          No photos are attached to this note.
        </p>
      )}
      {photos.map((photo) => (
        <figure key={photo.id} className="bg-[var(--surface-container-low)] rounded-xl p-2 shadow-xs flex flex-col gap-1.5">
          {photo.url ? (
            <a href={photo.url} target="_blank" rel="noopener noreferrer" className="block rounded-lg overflow-hidden group relative">
              {/* eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL, not optimizable */}
              <img
                src={photo.url}
                alt={`Handwritten page ${photo.page}`}
                className="w-full h-auto bg-[var(--surface-container-highest)]"
                loading={photo.page > 2 ? 'lazy' : 'eager'}
              />
              <span className="absolute bottom-2 right-2 px-2 py-1 rounded-md bg-black/60 text-white text-[11px] font-medium flex items-center gap-1 opacity-90">
                <Icon d={ICONS.open} className="w-3 h-3" /> Full size
              </span>
            </a>
          ) : (
            <div className="h-40 rounded-lg bg-[var(--surface-container)] flex items-center justify-center text-[12px] text-[var(--text-secondary)] text-center px-4">
              This photo couldn&apos;t be loaded. Reload the page to try again.
            </div>
          )}
          <figcaption className="text-[11px] font-medium text-[var(--text-secondary)] px-1">Sheet {photo.page}</figcaption>
        </figure>
      ))}
    </div>
  );

  return (
    <div className="min-h-screen bg-[var(--canvas)] text-[var(--text-primary)] flex flex-col">
      {/* Header */}
      <header className="sticky top-0 z-40 bg-[var(--surface)]/90 backdrop-blur-xl border-b border-[var(--border-rule)]">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Link
              href={notebookPath}
              aria-label={`Back to ${notebookTitle}`}
              className="w-10 h-10 -ml-2 flex items-center justify-center rounded-full text-[var(--text-primary)] hover:text-[var(--primary)] hover:bg-[var(--surface-container)] transition-colors shrink-0"
            >
              <Icon d={ICONS.back} className="w-5 h-5" />
            </Link>
            <div className="flex flex-col min-w-0">
              <span className="font-serif font-semibold text-[17px] leading-tight truncate">Review note</span>
              <span className="text-[12px] font-mono text-[var(--text-secondary)] truncate">{notebookSlug}</span>
            </div>
          </div>
          <ThemeToggle />
        </div>
      </header>

      <main className="max-w-6xl mx-auto w-full px-4 sm:px-6 lg:px-8 pt-3 pb-44 flex-1 flex flex-col gap-3">
        {/* Meta + view toggle */}
        <div className="flex items-center justify-between gap-2 py-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold tracking-wide uppercase ${
                isPublished
                  ? 'bg-[var(--status-published-bg)] text-[var(--status-published-text)] border border-[var(--status-published-border)]'
                  : 'bg-[var(--secondary-container)] text-[var(--on-secondary-container)]'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${isPublished ? 'bg-[var(--status-published-text)]' : 'bg-[var(--on-secondary-container)]'}`}
              />
              {isPublished ? 'Published' : 'Draft'}
            </span>
            {!isPublished && (
              <span
                aria-live="polite"
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold shadow-xs ${
                  flagCount > 0
                    ? 'bg-[var(--status-flagged-bg)] text-[var(--status-flagged-text)]'
                    : 'bg-[var(--status-published-bg)] text-[var(--status-published-text)]'
                }`}
              >
                <Icon d={flagCount > 0 ? ICONS.flag : ICONS.check} className="w-3.5 h-3.5" />
                {formatFlagCounter(flagCount)}
              </span>
            )}
            {isDirty && <span className="text-[11px] text-[var(--text-secondary)]">Unsaved changes</span>}
          </div>

          {/* Mobile Text/Photo toggle */}
          <div role="tablist" aria-label="Show" className="lg:hidden flex items-center bg-[var(--surface-container-high)] p-0.5 rounded-xl shrink-0">
            {(['text', 'photo'] as const).map((view) => (
              <button
                key={view}
                type="button"
                role="tab"
                aria-selected={mobileView === view}
                onClick={() => {
                  setMobileView(view);
                  closeFlag();
                }}
                className={`px-3 py-1.5 rounded-lg text-[13px] font-medium flex items-center gap-1 transition-colors ${
                  mobileView === view
                    ? 'bg-[var(--primary-container)] text-white shadow-xs'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Icon d={view === 'text' ? ICONS.text : ICONS.photo} className="w-4 h-4" />
                {view === 'text' ? 'Text' : 'Photo'}
              </button>
            ))}
          </div>
        </div>

        {/* Publish success / live link */}
        {isPublished && publicPath && (
          <div role="status" className="p-4 rounded-xl bg-[var(--status-published-bg)] border border-[var(--status-published-border)] shadow-xs">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-start gap-2 min-w-0">
                <Icon d={ICONS.verified} className="w-5 h-5 text-[var(--primary)] shrink-0 mt-0.5" />
                <div className="flex flex-col min-w-0">
                  <span className="text-[15px] font-medium text-[var(--primary)]">
                    {justPublished ? 'Published to your class notebook' : 'This note is live'}
                  </span>
                  <a
                    href={publicPath}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[12px] font-mono text-[var(--text-secondary)] hover:underline truncate"
                  >
                    {publicUrl ?? publicPath}
                  </a>
                </div>
              </div>
              <button
                type="button"
                onClick={copyLink}
                className="h-9 px-3 rounded-lg bg-[var(--primary)] text-[var(--on-primary)] text-[13px] font-medium flex items-center gap-1.5 shrink-0 active:scale-95 transition-transform"
              >
                <Icon d={copied ? ICONS.check : ICONS.copy} className="w-4 h-4" />
                {copied ? 'Copied' : 'Copy link'}
              </button>
            </div>
          </div>
        )}

        {failedPages.length > 0 && (
          <p role="status" className="text-[13px] text-[var(--status-flagged-text)] bg-[var(--status-flagged-bg)] border border-[var(--status-flagged-border)] rounded-xl px-4 py-2.5">
            {joinPages(failedPages)} The other pages are in this draft.
          </p>
        )}

        <div className="grid lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-6 items-start">
          {/* Photos: left column on desktop, "Photo" tab on mobile */}
          <aside
            className={`${mobileView === 'photo' ? 'block' : 'hidden'} lg:block lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto lg:pr-1`}
          >
            {photosPanel}
          </aside>

          {/* Document */}
          <section className={`${mobileView === 'text' ? 'flex' : 'hidden'} lg:flex flex-col gap-3`}>
            <div ref={sheetRef} className="relative bg-[var(--surface-container-lowest)] border border-[var(--border-rule)] rounded-xl p-5 sm:p-6 shadow-xs flex flex-col">
              <div className="flex flex-col gap-1 pb-4 mb-2">
                <div className="flex items-center gap-1.5 text-[var(--text-secondary)] text-[11px] font-semibold tracking-wide">
                  <Icon d={ICONS.calendar} className="w-3.5 h-3.5" />
                  <span>{formatDate(createdAt)}</span>
                  <span className="mx-1">•</span>
                  <Icon d={ICONS.scan} className="w-3.5 h-3.5" />
                  <span>
                    {photos.length} handwritten {photos.length === 1 ? 'sheet' : 'sheets'}
                  </span>
                </div>
                <label htmlFor="note-title" className="sr-only">
                  Note title
                </label>
                <input
                  id="note-title"
                  value={title}
                  maxLength={MAX_NOTE_TITLE_LENGTH}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Untitled note"
                  className="font-serif text-[22px] leading-[30px] font-semibold tracking-tight bg-transparent text-[var(--text-primary)] rounded-lg -mx-2 px-2 py-1 border border-transparent hover:border-[var(--border-rule)] focus:border-[var(--primary)] focus:outline-none transition-colors"
                />
              </div>

              {/* Review / Edit text */}
              <div role="tablist" aria-label="Text mode" className="flex items-center gap-1 mb-4 border-b border-[var(--border-rule)]">
                {(['review', 'edit'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={textMode === mode}
                    onClick={() => {
                      setTextMode(mode);
                      closeFlag();
                    }}
                    className={`px-3 py-2 -mb-px text-[13px] font-medium border-b-2 transition-colors ${
                      textMode === mode
                        ? 'border-[var(--primary)] text-[var(--primary)]'
                        : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {mode === 'review' ? 'Review' : 'Edit text'}
                  </button>
                ))}
              </div>

              {textMode === 'review' ? (
                content.trim() ? (
                  <FlaggedMarkdown
                    content={content}
                    activeOffset={openFlag?.offset ?? null}
                    onFlagClick={handleFlagClick}
                    onFigureRemove={handleFigureRemove}
                    onFigureRotate={handleFigureRotate}
                    figureVersions={figureVersions}
                    busyFigures={busyFigures}
                  />
                ) : (
                  <p className="text-[15px] text-[var(--text-secondary)]">This note has no text yet. Switch to Edit text to write it.</p>
                )
              ) : (
                <div className="flex flex-col gap-2">
                  <label htmlFor="note-content" className="sr-only">
                    Note text (Markdown)
                  </label>
                  <textarea
                    id="note-content"
                    value={content}
                    onChange={(e) => setContent(e.target.value)}
                    spellCheck
                    className="w-full min-h-[55vh] resize-y bg-[var(--surface-container-low)] border border-[var(--border-rule)] rounded-xl p-4 font-mono text-[14px] leading-[22px] text-[var(--text-primary)] focus:outline-none focus:border-[var(--primary)]"
                  />
                  <p className="text-[12px] text-[var(--text-secondary)]">
                    Markdown is supported. Words in <code className="font-mono">[?word?]</code> are still flagged; remove the brackets once a word is right.
                  </p>
                </div>
              )}

              {/* Flag popover */}
              {openFlag && textMode === 'review' && (
                <div
                  ref={popoverRef}
                  role="dialog"
                  aria-label={`Flagged word: ${openFlag.word}`}
                  style={{ top: openFlag.top, left: openFlag.left, width: POPOVER_WIDTH }}
                  className="absolute z-30 bg-[var(--surface)] border border-[var(--border-rule)] rounded-xl shadow-xl p-3 flex flex-col gap-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-[var(--status-flagged-text)] text-[13px] font-medium min-w-0">
                      <Icon d={ICONS.flag} className="w-4 h-4 shrink-0" />
                      <span className="truncate">Couldn&apos;t read this clearly</span>
                    </div>
                    <button type="button" onClick={closeFlag} aria-label="Close" className="text-[var(--text-secondary)] hover:text-[var(--text-primary)] p-0.5 rounded">
                      <Icon d={ICONS.close} className="w-4 h-4" />
                    </button>
                  </div>

                  {editingWord === null ? (
                    <>
                      <p className="font-serif text-[17px] text-[var(--text-primary)] break-words">“{openFlag.word}”</p>
                      <p className="text-[12px] text-[var(--text-secondary)]">Compare it with the photo, then keep it or type the right word.</p>
                      <div className="grid grid-cols-2 gap-2 pt-1">
                        <button
                          type="button"
                          onClick={keepFlag}
                          className="py-2 px-2 rounded-lg bg-[var(--surface-container)] hover:bg-[var(--surface-container-high)] text-[var(--text-primary)] text-[13px] font-medium flex items-center justify-center gap-1 transition-colors"
                        >
                          <Icon d={ICONS.check} className="w-4 h-4" /> Keep
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingWord(openFlag.word)}
                          className="py-2 px-2 rounded-lg bg-[var(--primary-container)] text-white text-[13px] font-medium flex items-center justify-center gap-1 shadow-xs hover:bg-[var(--primary-hover)] transition-colors"
                        >
                          <Icon d={ICONS.edit} className="w-4 h-4" /> Edit
                        </button>
                      </div>
                    </>
                  ) : (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        applyEdit();
                      }}
                      className="flex flex-col gap-2"
                    >
                      <label htmlFor="flag-edit" className="text-[12px] text-[var(--text-secondary)]">
                        Correct word
                      </label>
                      <input
                        id="flag-edit"
                        ref={editInputRef}
                        value={editingWord}
                        onChange={(e) => setEditingWord(e.target.value)}
                        maxLength={200}
                        className="h-10 px-3 rounded-lg border border-[var(--border-rule)] bg-[var(--surface-container-lowest)] text-[15px] font-serif focus:outline-none focus:border-[var(--primary)]"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingWord(null)}
                          className="py-2 rounded-lg bg-[var(--surface-container)] hover:bg-[var(--surface-container-high)] text-[13px] font-medium"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={!editingWord.trim()}
                          className="py-2 rounded-lg bg-[var(--primary-container)] text-white text-[13px] font-medium disabled:opacity-50"
                        >
                          Apply
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}
            </div>

            {/* Readiness check */}
            {!isPublished && (
              <div className="px-4 py-3 bg-[var(--surface-container)] rounded-xl flex items-center justify-between gap-3 shadow-xs">
                <div className="flex items-center gap-3">
                  <div
                    className={`w-8 h-8 rounded-full flex items-center justify-center ${
                      flagCount > 0
                        ? 'bg-[var(--status-flagged-bg)] text-[var(--status-flagged-text)]'
                        : 'bg-[var(--status-published-bg)] text-[var(--status-published-text)]'
                    }`}
                  >
                    <Icon d={ICONS.verified} className="w-4.5 h-4.5" />
                  </div>
                  <div className="flex flex-col">
                    <span className="text-[13px] font-medium text-[var(--text-primary)]">Readiness check</span>
                    <span className="text-[12px] text-[var(--text-secondary)]">
                      {flagCount > 0
                        ? `${flagCount} flagged ${flagCount === 1 ? 'word' : 'words'} pending review`
                        : 'All flagged words checked'}
                    </span>
                  </div>
                </div>
                {flagCount > 0 && (
                  <button type="button" onClick={resolveAll} className="text-[13px] font-medium text-[var(--primary)] hover:underline shrink-0">
                    Keep all
                  </button>
                )}
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  setDialogError(null);
                  setDialog('delete');
                }}
                className="text-[13px] font-medium text-[var(--error)] hover:underline flex items-center gap-1 px-1 py-1"
              >
                <Icon d={ICONS.trash} className="w-4 h-4" /> Delete note
              </button>
            </div>
          </section>
        </div>
      </main>

      {/* Sticky action bar */}
      <div className="fixed bottom-0 left-0 right-0 z-40 bg-[var(--surface)]/95 backdrop-blur-md shadow-[0_-4px_16px_rgba(0,0,0,0.06)] border-t border-[var(--border-rule)] px-4 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
        <div className="max-w-[480px] mx-auto flex flex-col gap-1.5">
          {error ? (
            <p role="alert" className="flex items-center justify-center gap-1.5 py-1 px-2 text-center text-[12px] font-medium rounded-lg bg-[var(--error-container)] text-[var(--on-error-container)]">
              <Icon d={ICONS.info} className="w-3.5 h-3.5 shrink-0" />
              {error}
            </p>
          ) : !isPublished && flagCount > 0 ? (
            <p className="flex items-center justify-center gap-1.5 py-1 px-2 text-center text-[12px] font-medium rounded-lg bg-[var(--status-flagged-bg)] text-[var(--status-flagged-text)]">
              <Icon d={ICONS.info} className="w-3.5 h-3.5 shrink-0" />
              Review recommended: {flagCount} flagged {flagCount === 1 ? 'word remains' : 'words remain'}
            </p>
          ) : !isPublished ? (
            <p className="flex items-center justify-center gap-1.5 py-1 px-2 text-center text-[12px] font-medium rounded-lg bg-[var(--status-published-bg)] text-[var(--status-published-text)]">
              <Icon d={ICONS.check} className="w-3.5 h-3.5 shrink-0" />
              Ready to publish
            </p>
          ) : null}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={save}
              disabled={!isDirty || isPending}
              className="h-11 px-4 rounded-xl bg-[var(--surface-container)] hover:bg-[var(--surface-container-high)] text-[var(--text-primary)] text-[14px] font-medium flex items-center justify-center gap-1.5 active:scale-95 transition-all shrink-0 disabled:opacity-50 disabled:active:scale-100"
            >
              <Icon d={ICONS.save} className="w-4.5 h-4.5" />
              {isPublished ? 'Save changes' : 'Save draft'}
            </button>
            {isPublished ? (
              <button
                type="button"
                onClick={() => {
                  setDialogError(null);
                  setDialog('unpublish');
                }}
                disabled={isPending}
                className="h-11 flex-1 rounded-xl border border-[var(--border-rule)] bg-[var(--surface)] hover:bg-[var(--surface-container)] text-[var(--text-primary)] text-[14px] font-medium flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
              >
                <Icon d={ICONS.unpublish} className="w-4.5 h-4.5" />
                Unpublish
              </button>
            ) : (
              <button
                type="button"
                onClick={requestPublish}
                disabled={isPending}
                className="h-11 flex-1 rounded-xl bg-[var(--primary)] hover:opacity-90 text-[var(--on-primary)] text-[14px] font-medium flex items-center justify-center gap-2 shadow-md transition-colors disabled:opacity-60"
              >
                <Icon d={ICONS.publish} className="w-4.5 h-4.5" />
                {isPending && !dialog ? 'Working…' : 'Publish note'}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Toast */}
      <div
        aria-live="polite"
        className={`fixed top-20 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full shadow-lg text-[13px] font-medium flex items-center gap-1.5 bg-[var(--text-primary)] text-[var(--canvas)] transition-opacity duration-200 ${
          toast ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        {toast && (
          <>
            <Icon d={ICONS.check} className="w-4 h-4" />
            {toast}
          </>
        )}
      </div>

      {/* Dialogs */}
      <ConfirmDialog
        open={dialog === 'publish'}
        title={`Publish with ${unresolvedTotal} unchecked ${unresolvedTotal === 1 ? 'word' : 'words'}?`}
        confirmLabel="Publish anyway"
        busyLabel="Publishing…"
        busy={isPending}
        error={dialogError}
        onCancel={() => {
          setDialog(null);
          setUnresolvedOverride(null);
        }}
        onConfirm={() => publish(true)}
      >
        <p>These words were hard to read and haven&apos;t been checked against the photo:</p>
        <ul className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto">
          {unresolvedSummary.map(({ word, count }) => (
            <li
              key={word}
              className="px-2 py-1 rounded-md bg-[var(--status-flagged-bg)] text-[var(--status-flagged-text)] border border-[var(--status-flagged-border)] text-[12px] font-mono"
            >
              {word}
              {count > 1 ? ` ×${count}` : ''}
            </li>
          ))}
        </ul>
        <p>If you publish now they&apos;ll appear as plain text, exactly as read. Anyone with the link can see the note.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={dialog === 'unpublish'}
        title="Unpublish this note?"
        confirmLabel="Unpublish"
        busyLabel="Unpublishing…"
        busy={isPending}
        error={dialogError}
        onCancel={() => setDialog(null)}
        onConfirm={unpublish}
      >
        <p>
          It will be removed from {publicPath ? <span className="font-mono">{publicPath}</span> : 'your public notebook'} and go back to your
          drafts. You can publish it again at any time.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={dialog === 'delete'}
        title="Delete this note?"
        tone="danger"
        confirmLabel="Delete note"
        busyLabel="Deleting…"
        busy={isPending}
        error={dialogError}
        onCancel={() => setDialog(null)}
        onConfirm={remove}
      >
        <p>
          <strong className="text-[var(--text-primary)]">&ldquo;{saved.title}&rdquo;</strong> and its {photos.length}{' '}
          {photos.length === 1 ? 'photo' : 'photos'} will be permanently deleted
          {isPublished ? ', and it will disappear from your public notebook' : ''}. This can&apos;t be undone.
        </p>
      </ConfirmDialog>
    </div>
  );
}
