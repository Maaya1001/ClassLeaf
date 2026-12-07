import { permanentRedirect } from 'next/navigation';

interface LegacyReviewPageProps {
  params: Promise<{ notebook: string; noteId: string }>;
}

/** Old review URL (Phase 2/3). The review page now lives at /dashboard/[notebook]/[note]. */
export default async function LegacyNoteReviewPage({ params }: LegacyReviewPageProps) {
  const { notebook, noteId } = await params;
  permanentRedirect(`/dashboard/${encodeURIComponent(notebook)}/${encodeURIComponent(noteId)}`);
}
