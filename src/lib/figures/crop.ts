import sharp from 'sharp';

/**
 * Cropping diagram figures out of a processed page photo (Phase 7, server only).
 *
 * Boxes come from Gemini as [ymin, xmin, ymax, xmax] on a 0–1000 grid over the
 * image it was sent (the preprocessed JPEG), so they are scaled to that
 * image's pixel size here.
 */

export type FigureBox = [number, number, number, number];
export type FigureRotation = 0 | 90 | 180 | 270;

/** Smallest side, as a share of the page, worth keeping as a figure. */
const MIN_SIDE = 60; // 6% of the page
/** Margin added around the AI's box so edge labels aren't cut off. */
const PAD = 25; // 2.5% of the page
const MAX_OUTPUT_SIDE = 1400;

/** A usable box, or null: 4 numbers in 0–1000, ordered, not tiny. */
export function normalizeBox(value: unknown): FigureBox | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const nums = value.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const [ymin, xmin, ymax, xmax] = nums.map((n) => Math.min(1000, Math.max(0, Math.round(n))));
  if (ymax - ymin < MIN_SIDE || xmax - xmin < MIN_SIDE) return null;
  return [ymin, xmin, ymax, xmax];
}

/** 0, 90, 180 or 270; anything that isn't a quarter turn counts as 0. */
export function normalizeRotation(value: unknown): FigureRotation {
  const raw = Number(value);
  if (!Number.isInteger(raw) || raw % 90 !== 0) return 0;
  const n = ((raw % 360) + 360) % 360;
  return (n === 90 || n === 180 || n === 270 ? n : 0) as FigureRotation;
}

/** Pixel rectangle for a box (with margin), clamped to the image. */
export function boxToPixels(box: FigureBox, width: number, height: number) {
  const [ymin, xmin, ymax, xmax] = box;
  const top = Math.max(0, Math.floor(((ymin - PAD) / 1000) * height));
  const left = Math.max(0, Math.floor(((xmin - PAD) / 1000) * width));
  const bottom = Math.min(height, Math.ceil(((ymax + PAD) / 1000) * height));
  const right = Math.min(width, Math.ceil(((xmax + PAD) / 1000) * width));
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/** Crops, turns upright and compresses one figure. */
export async function cropFigure(page: Buffer, box: FigureBox, rotation: FigureRotation): Promise<Buffer> {
  const meta = await sharp(page).metadata();
  if (!meta.width || !meta.height) throw new Error('Page image has no size.');
  const region = boxToPixels(box, meta.width, meta.height);
  // Two steps: in one sharp pipeline the rotation would apply before the crop.
  const cut = await sharp(page).extract(region).toBuffer();
  return sharp(cut)
    .rotate(rotation)
    .resize({ width: MAX_OUTPUT_SIDE, height: MAX_OUTPUT_SIDE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
}
