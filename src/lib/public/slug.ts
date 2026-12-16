/**
 * Stable per-note URL slugs (/[username]/[project]/[slug]).
 * A note gets its slug on first publish and keeps it for good, so a shared
 * link survives title edits and unpublish/republish.
 * Same rule as the SQL backfill in the phase 5 migration.
 */

export const MAX_NOTE_SLUG_BASE = 60;
export const NOTE_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function slugifyTitle(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // é -> e
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NOTE_SLUG_BASE)
    .replace(/-+$/g, '');
  return slug || 'note';
}

/** First of base, base-2, base-3, … that isn't taken in this notebook. */
export function pickUniqueSlug(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

export function isValidNoteSlug(value: string): boolean {
  return value.length >= 1 && value.length <= 80 && NOTE_SLUG_PATTERN.test(value);
}
