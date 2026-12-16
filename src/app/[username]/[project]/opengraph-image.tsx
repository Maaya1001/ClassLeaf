import { ImageResponse } from 'next/og';
import { notFound } from 'next/navigation';
import { getPublicNotebook } from '@/lib/public/cached';

/** Link-preview card (WhatsApp, Telegram…) for the notebook and its notes. */
export const alt = 'A public ClassLeaf notebook';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const revalidate = 3600;

export default async function Image({ params }: { params: Promise<{ username: string; project: string }> }) {
  const { username, project } = await params;
  const data = await getPublicNotebook(username, project);
  if (!data) notFound();

  const count = data.notes.length;
  const title = data.notebook.title.length > 80 ? `${data.notebook.title.slice(0, 79)}…` : data.notebook.title;

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: '72px 80px',
          background: '#FAF7F2',
          color: '#2B2A28',
          fontFamily: 'Georgia, serif',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, color: '#0E5653', fontSize: 34, fontWeight: 600 }}>
          <div style={{ width: 18, height: 18, borderRadius: 9, background: '#0E5653' }} />
          ClassLeaf
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <div style={{ fontSize: 72, fontWeight: 700, lineHeight: 1.1, letterSpacing: -1 }}>{title}</div>
          <div style={{ fontSize: 34, color: '#6B665E' }}>
            {`by @${data.username} · ${count} ${count === 1 ? 'note' : 'notes'}`}
          </div>
        </div>
        <div style={{ display: 'flex', height: 8, width: 160, borderRadius: 4, background: '#0E5653' }} />
      </div>
    ),
    size
  );
}
