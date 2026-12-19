'use client';

import { useEffect } from 'react';

/** Last-resort screen when the root layout itself fails. It can't rely on app styles. */
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: 'system-ui, sans-serif',
          background: '#FAF7F2',
          color: '#2B2A28',
          textAlign: 'center',
          padding: 24,
        }}
      >
        <main>
          <h1 style={{ fontSize: 24, margin: '0 0 8px' }}>ClassLeaf couldn’t load</h1>
          <p style={{ color: '#6B665E', margin: '0 0 20px' }}>Please try again in a moment.</p>
          <button
            type="button"
            onClick={() => retry()}
            style={{
              minHeight: 44,
              padding: '0 20px',
              borderRadius: 10,
              border: 0,
              background: '#2F6F6B',
              color: '#FFFFFF',
              fontSize: 15,
              cursor: 'pointer',
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
