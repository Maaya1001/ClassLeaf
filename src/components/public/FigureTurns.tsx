'use client';

import { useEffect } from 'react';

/**
 * Lets readers of a public note turn a sideways diagram with the ↺ / ↻
 * buttons that renderNoteHtml puts under each figure (Phase 7).
 *
 * Only this reader's view changes: nothing is saved. The note HTML stays a
 * static string, so this listens for clicks on the whole page once (however
 * many notes a notebook page shows) and turns the image with CSS, fitting a
 * quarter-turned image to the column width.
 */
let listeners = 0;

function layout(figure: HTMLElement) {
  const img = figure.querySelector<HTMLImageElement>('.note-figure-frame img');
  const frame = figure.querySelector<HTMLElement>('.note-figure-frame');
  if (!img || !frame) return;
  const rot = Number(figure.dataset.rot ?? 0);
  if (rot % 180 === 0) {
    img.style.transform = rot ? 'rotate(180deg)' : '';
    frame.style.height = '';
    return;
  }
  // Size as laid out unturned; turned, its width becomes the height.
  img.style.transform = '';
  const w = img.offsetWidth;
  const h = img.offsetHeight;
  if (!w || !h) return;
  const room = frame.clientWidth || figure.clientWidth || w;
  const s = Math.min(1, room / h, 520 / w);
  const tx = (h * s) / 2 - w / 2;
  const ty = (w * s) / 2 - h / 2;
  img.style.transform = `translate(${tx}px, ${ty}px) rotate(${rot}deg) scale(${s})`;
  frame.style.height = `${w * s}px`;
}

function onClick(event: MouseEvent) {
  const button = (event.target as Element | null)?.closest<HTMLButtonElement>('button[data-turn]');
  const figure = button?.closest<HTMLElement>('.note-figure');
  if (!button || !figure) return;
  const step = button.dataset.turn === 'left' ? 270 : 90;
  figure.dataset.rot = String((Number(figure.dataset.rot ?? 0) + step) % 360);
  layout(figure);
}

function onResize() {
  document.querySelectorAll<HTMLElement>('.note-figure[data-rot]').forEach(layout);
}

export function FigureTurns() {
  useEffect(() => {
    if (listeners++ === 0) {
      document.addEventListener('click', onClick);
      window.addEventListener('resize', onResize);
    }
    return () => {
      if (--listeners === 0) {
        document.removeEventListener('click', onClick);
        window.removeEventListener('resize', onResize);
      }
    };
  }, []);
  return null;
}
