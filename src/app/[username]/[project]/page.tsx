import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getPublicNotebook } from '@/lib/public/cached';
import { excerpt } from '@/lib/public/notebook';
import { notFoundMetadata, publicMetadata } from '@/lib/public/metadata';
import { NoteMarkdown } from '@/components/public/NoteMarkdown';
import { NoteMeta } from '@/components/public/NoteMeta';
import { OriginalPhotos } from '@/components/public/OriginalPhotos';
import { NotebookContext, ReaderFooter, ReaderTopBar } from '@/components/public/ReaderChrome';

/*
 * Public notebook: every published note, oldest first. No login.
 *
 * Cached (ISR): rendered on first visit, then served from cache. The review
 * page's server actions regenerate it on publish / unpublish / edit / delete
 * (revalidateTag + revalidatePath), so changes show within seconds. The
 * revalidate below is only a safety net (PUBLIC_PAGE_REVALIDATE_SECONDS); it
 * must be a literal for Next.js to read it.
 */
export const revalidate = 3600;

/** Nothing is prerendered at build; each notebook is cached on first visit. */
export function generateStaticParams(): { username: string; project: string }[] {
  return [];
}

interface PageProps {
  params: Promise<{ username: string; project: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { username, project } = await params;
  const data = await getPublicNotebook(username, project);
  if (!data) return notFoundMetadata;

  const count = data.notes.length;
  const description =
    data.notebook.description?.trim() ||
    `${count} ${count === 1 ? 'note' : 'notes'} by @${data.username}. ${excerpt(data.notes[0].content, 120)}`;
  return publicMetadata({
    title: `${data.notebook.title} — @${data.username} on ClassLeaf`,
    description: excerpt(description, 200),
    path: `/${data.username}/${data.notebook.slug}`,
    type: 'website',
    author: data.username,
  });
}

export default async function PublicNotebookPage({ params }: PageProps) {
  const { username, project } = await params;
  const data = await getPublicNotebook(username, project);
  // Missing user, missing notebook, or no published notes: all the same 404.
  if (!data) notFound();

  const base = `/${data.username}/${data.notebook.slug}`;

  return (
    <div className="mx-auto w-full max-w-6xl flex-1 px-5 pt-4 pb-10 sm:px-8">
      <ReaderTopBar />

      <div className="mt-6 lg:grid lg:grid-cols-[minmax(0,1fr)_680px_minmax(0,1fr)] lg:gap-10">
        <nav aria-label="Notes in this notebook" className="no-print hidden lg:block">
          <div className="sticky top-8">
            <p className="mb-3 text-[12px] font-semibold tracking-[0.04em] text-[var(--text-secondary)] uppercase">Contents</p>
            <ol className="flex flex-col gap-1 border-l border-[var(--border-rule)]">
              {data.notes.map((note) => (
                <li key={note.id}>
                  <a
                    href={`#${note.slug}`}
                    className="-ml-px block border-l-2 border-transparent py-1.5 pl-3 text-[14px] leading-5 text-[var(--text-secondary)] hover:border-[var(--primary)] hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--primary)]"
                  >
                    {note.title}
                  </a>
                </li>
              ))}
            </ol>
          </div>
        </nav>

        <main id="main" className="min-w-0">
          <header className="flex flex-col gap-3 border-b border-[var(--border-rule)] pb-6">
            <NotebookContext
              as="h1"
              username={data.username}
              title={data.notebook.title}
              lastUpdated={data.lastUpdated}
              noteCount={data.notes.length}
            />
            {data.notebook.description && (
              <p className="text-[15px] leading-[22px] text-[var(--text-secondary)]">{data.notebook.description}</p>
            )}
          </header>

          {data.notes.length > 1 && (
            <details className="no-print mt-6 rounded-xl border border-[var(--border-rule)] bg-[var(--surface)] lg:hidden">
              <summary className="flex min-h-11 cursor-pointer items-center px-4 text-[15px] font-medium">
                Contents ({data.notes.length} notes)
              </summary>
              <ol className="flex flex-col px-4 pb-3">
                {data.notes.map((note) => (
                  <li key={note.id}>
                    <a href={`#${note.slug}`} className="block py-2.5 text-[15px] text-[var(--primary)]">
                      {note.title}
                    </a>
                  </li>
                ))}
              </ol>
            </details>
          )}

          <div className="mt-6 flex flex-col gap-6">
            {data.notes.map((note) => (
              <article
                key={note.id}
                id={note.slug}
                aria-labelledby={`${note.slug}-title`}
                className="scroll-mt-6 rounded-xl border border-[var(--border-rule)] bg-[var(--surface)] p-5 sm:p-8"
              >
                <div className="flex flex-col gap-4">
                  <NoteMeta publishedAt={note.publishedAt} readMinutes={note.readMinutes} />
                  <h2
                    id={`${note.slug}-title`}
                    className="font-serif text-[24px] leading-8 font-semibold tracking-[-0.01em] text-[var(--text-primary)] sm:text-[28px] sm:leading-9"
                  >
                    <Link href={`${base}/${note.slug}`} className="rounded hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)]">
                      {note.title}
                    </Link>
                  </h2>
                  <OriginalPhotos images={note.images} noteTitle={note.title} />
                  <NoteMarkdown content={note.content} headingShift={2} />
                </div>
              </article>
            ))}
          </div>

          <ReaderFooter sharePath={base} shareTitle={data.notebook.title} shareLabel="Share notebook" />
        </main>
      </div>
    </div>
  );
}
