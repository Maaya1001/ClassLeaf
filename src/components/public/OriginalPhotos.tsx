import type { PublicImage } from '@/lib/public/notebook';

/**
 * Collapsible "View original photo". Images point at /api/img/<id>, which signs
 * a fresh storage URL per request, so cached pages never hold an expiring URL.
 * Lazy images inside a closed <details> aren't fetched until it is opened.
 */
export function OriginalPhotos({ images, noteTitle }: { images: PublicImage[]; noteTitle: string }) {
  if (images.length === 0) return null;
  const many = images.length > 1;

  return (
    <details className="group no-print rounded-xl border border-[var(--border-rule)] bg-[var(--surface-container-low)]">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-4 py-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)] [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-3">
          <span aria-hidden="true" className="flex h-9 w-9 items-center justify-center rounded-lg bg-[var(--surface)] text-[var(--primary)]">
            <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M4 16l4.586-4.586a2 2 0 0 1 2.828 0L16 16m-2-2 1.586-1.586a2 2 0 0 1 2.828 0L20 14m-6-6h.01M6 20h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2z" />
            </svg>
          </span>
          <span className="flex flex-col">
            <span className="text-[15px] font-medium text-[var(--text-primary)]">
              View original {many ? 'photos' : 'photo'}
            </span>
            <span className="text-[13px] text-[var(--text-secondary)]">
              {images.length} handwritten {many ? 'pages' : 'page'}
            </span>
          </span>
        </span>
        <svg
          aria-hidden="true"
          className="h-5 w-5 shrink-0 text-[var(--text-secondary)] transition-transform group-open:rotate-180"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.8}
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="m19 9-7 7-7-7" />
        </svg>
      </summary>
      <div className="flex flex-col gap-4 px-4 pb-4">
        {images.map((img, i) => (
          <figure key={img.id} className="overflow-hidden rounded-lg border border-[var(--border-rule)] bg-[var(--surface)]">
            <a href={`/api/img/${img.id}`} target="_blank" rel="noopener noreferrer">
              {/* eslint-disable-next-line @next/next/no-img-element -- a redirect to a short-lived signed URL; next/image would cache the signed target */}
              <img
                src={`/api/img/${img.id}`}
                alt={`Original handwritten page ${i + 1} of “${noteTitle}”`}
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
                className="block h-auto w-full"
              />
            </a>
            {many && (
              <figcaption className="border-t border-[var(--border-rule)] px-3 py-2 text-[13px] text-[var(--text-secondary)]">
                Page {i + 1} of {images.length}
              </figcaption>
            )}
          </figure>
        ))}
        <p className="text-center text-[13px] text-[var(--text-secondary)]">Tap a photo to open it full size</p>
      </div>
    </details>
  );
}
