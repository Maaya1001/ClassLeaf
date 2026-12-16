import 'server-only';
import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import { createAnonClient } from '@/lib/supabase/anon';
import { PUBLIC_PAGE_REVALIDATE_SECONDS } from '@/lib/constants/public';

const PUBLIC_DATA_VERSION = 'v3';
import { fetchPublicNotebook, publicNotebookTag, type PublicNotebook } from '@/lib/public/notebook';

/**
 * Cached per notebook and tagged, so the review page's server actions can
 * regenerate it the moment a note is published, unpublished, edited or deleted
 * (see revalidatePublicNotebook). React cache() dedupes the page and its
 * generateMetadata within one render.
 */
export const getPublicNotebook = cache(async (username: string, notebookSlug: string): Promise<PublicNotebook | null> => {
  return unstable_cache(
    () => fetchPublicNotebook(createAnonClient(), username, notebookSlug),
    // Bump PUBLIC_DATA_VERSION when the cached shape changes: entries survive deploys.
    ['public-notebook', PUBLIC_DATA_VERSION, username, notebookSlug],
    { tags: [publicNotebookTag(username, notebookSlug)], revalidate: PUBLIC_PAGE_REVALIDATE_SECONDS }
  )();
});
