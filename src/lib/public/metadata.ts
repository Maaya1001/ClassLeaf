import type { Metadata } from 'next';
import { PUBLIC_PAGES_NOINDEX } from '@/lib/constants/public';

/** Robots rule for every public notebook page (see PUBLIC_PAGES_NOINDEX). */
export const publicRobots: Metadata['robots'] = PUBLIC_PAGES_NOINDEX
  ? { index: false, follow: false, googleBot: { index: false, follow: false } }
  : { index: true, follow: true };

/**
 * Title, description and Open Graph / Twitter tags, so links shared in
 * WhatsApp and Telegram show a proper preview card.
 */
export function publicMetadata({
  title,
  description,
  path,
  type,
  publishedTime,
  modifiedTime,
  author,
  imagePath,
}: {
  title: string;
  description: string;
  path: string;
  type: 'website' | 'article';
  publishedTime?: string | null;
  modifiedTime?: string;
  author: string;
  /**
   * Preview image. Note pages pass the notebook's generated card: setting
   * openGraph in a child segment replaces the image it would inherit.
   */
  imagePath?: string;
}): Metadata {
  return {
    title,
    description,
    robots: publicRobots,
    alternates: { canonical: path },
    openGraph: {
      title,
      description,
      url: path,
      siteName: 'ClassLeaf',
      locale: 'en_US',
      ...(imagePath ? { images: [{ url: imagePath, width: 1200, height: 630, alt: title }] } : {}),
      ...(type === 'article'
        ? {
            type: 'article',
            authors: [`@${author}`],
            ...(publishedTime ? { publishedTime } : {}),
            ...(modifiedTime ? { modifiedTime } : {}),
          }
        : { type: 'website' }),
    },
    twitter: { card: 'summary_large_image', title, description, ...(imagePath ? { images: [imagePath] } : {}) },
  };
}

export const notFoundMetadata: Metadata = {
  title: 'Notebook not found — ClassLeaf',
  robots: { index: false, follow: false },
};
