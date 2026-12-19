'use client';

import { useEffect } from 'react';
import { HomeLink, MessagePanel, primaryButtonClass } from '@/components/states/StatePanels';

export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <MessagePanel
      eyebrow="Something went wrong"
      title="This page couldn’t load"
      body="It may be a brief connection problem. Try again, and if it keeps happening, come back in a few minutes."
      actions={
        <>
          <button type="button" onClick={() => retry()} className={primaryButtonClass}>
            Try again
          </button>
          <HomeLink />
        </>
      }
    />
  );
}
