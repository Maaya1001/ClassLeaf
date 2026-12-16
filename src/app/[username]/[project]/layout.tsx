import 'katex/dist/katex.min.css';

/** Public reader pages: notebook (/[username]/[project]) and note pages. */
export default function PublicNotebookLayout({ children }: { children: React.ReactNode }) {
  return <div className="reader-theme flex min-h-full flex-1 flex-col bg-[var(--canvas)] text-[var(--text-primary)]">{children}</div>;
}
