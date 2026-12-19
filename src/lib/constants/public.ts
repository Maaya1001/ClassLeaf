/**
 * Public notebook pages (/[username]/[project] and its note pages).
 */

/**
 * Keep public notebooks out of search engines. Shared links still work and
 * still show link previews; they just aren't listed in Google and friends.
 * Set to false to let search engines index published notebooks.
 */
export const PUBLIC_PAGES_NOINDEX = true;

/**
 * Host shown in "public link" labels (e.g. classleaf.tricerolabs.com/maya/…).
 * Comes from NEXT_PUBLIC_SITE_URL, so it follows the deployed domain.
 */
export const PUBLIC_SITE_HOST = (() => {
  try {
    return new URL(process.env.NEXT_PUBLIC_SITE_URL ?? '').host || 'classleaf.tricerolabs.com';
  } catch {
    return 'classleaf.tricerolabs.com';
  }
})();

/**
 * Safety net only: published pages are regenerated on demand the moment a note
 * is published, unpublished, edited or deleted. This just bounds how stale a
 * page can get if a change happens outside those paths (e.g. a manual DB edit).
 */
export const PUBLIC_PAGE_REVALIDATE_SECONDS = 3600;

/**
 * Lifetime of the signed storage URL that /api/img/[imageId] redirects to.
 * Never baked into cached HTML: pages link to /api/img/<id>, which signs a
 * fresh URL on every (browser-cache-missed) request.
 */
export const IMAGE_SIGNED_URL_TTL_SECONDS = 600;

/** How long a browser may reuse the /api/img redirect. Must stay below the TTL. */
export const IMAGE_REDIRECT_MAX_AGE_SECONDS = 300;

/** Average reading speed used for "N min read". */
export const WORDS_PER_MINUTE = 200;
