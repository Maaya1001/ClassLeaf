const dateFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const shortFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** "Dec 7, 2026" */
export function formatDate(iso: string | null): string {
  return iso ? dateFormat.format(new Date(iso)) : '';
}

/** "Dec 7" this year, "Dec 7, 2025" otherwise. */
export function formatShortDate(iso: string, now = new Date()): string {
  const d = new Date(iso);
  return d.getUTCFullYear() === now.getUTCFullYear() ? shortFormat.format(d) : dateFormat.format(d);
}
