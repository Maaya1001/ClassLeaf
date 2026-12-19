/**
 * Photo clarity check for uploads: runs in the browser before upload, so a
 * blurry, dark or tiny photo can be retaken before it costs a Gemini request.
 *
 * Works on a grayscale copy of the photo scaled to CLARITY_SIDE on its long
 * side. Sharpness is the variance of the Laplacian (edge strength) over the
 * middle of the frame, where the page usually is. Thresholds were set from
 * 21 real notebook photos and blurred copies of them: sharp photos scored
 * 930–6300, a slight (still readable) blur 200+, an unreadable blur 138 or less.
 */
export const CLARITY_SIDE = 640;

export const CLARITY_LIMITS = {
  /** Below this the writing is too soft to read reliably. */
  minSharpness: 150,
  /** Mean brightness (0–255) below this is too dark. */
  minBrightness: 70,
  /** Mean brightness above this is washed out (glare / flash). */
  maxBrightness: 245,
  /** Shorter side of the original photo, in pixels. */
  minShortSide: 600,
} as const;

export type ClarityProblem = 'blurry' | 'dark' | 'bright' | 'small';

export interface ClarityResult {
  ok: boolean;
  problem: ClarityProblem | null;
  sharpness: number;
  brightness: number;
}

/** gray: one byte per pixel, row by row, width × height. */
export function assessClarity(
  gray: ArrayLike<number>,
  width: number,
  height: number,
  original: { width: number; height: number } = { width, height }
): ClarityResult {
  const x0 = Math.floor(width * 0.2);
  const x1 = Math.ceil(width * 0.8);
  const y0 = Math.floor(height * 0.2);
  const y1 = Math.ceil(height * 0.8);

  let sum = 0;
  let sumSq = 0;
  let n = 0;
  let light = 0;
  for (let y = Math.max(1, y0); y < Math.min(height - 1, y1); y++) {
    for (let x = Math.max(1, x0); x < Math.min(width - 1, x1); x++) {
      const i = y * width + x;
      const c = gray[i];
      const lap = gray[i - 1] + gray[i + 1] + gray[i - width] + gray[i + width] - 4 * c;
      sum += lap;
      sumSq += lap * lap;
      light += c;
      n++;
    }
  }
  if (n === 0) return { ok: true, problem: null, sharpness: 0, brightness: 0 };
  const mean = sum / n;
  const sharpness = Math.round(sumSq / n - mean * mean);
  const brightness = Math.round(light / n);

  let problem: ClarityProblem | null = null;
  if (Math.min(original.width, original.height) < CLARITY_LIMITS.minShortSide) problem = 'small';
  else if (brightness < CLARITY_LIMITS.minBrightness) problem = 'dark';
  else if (brightness > CLARITY_LIMITS.maxBrightness) problem = 'bright';
  else if (sharpness < CLARITY_LIMITS.minSharpness) problem = 'blurry';
  return { ok: problem === null, problem, sharpness, brightness };
}

export function clarityMessage(problem: ClarityProblem): string {
  switch (problem) {
    case 'blurry':
      return 'looks blurry, so some words may not be readable. Hold the camera steady and tap the screen to focus.';
    case 'dark':
      return 'is too dark to read well. Move to better light or turn on a lamp.';
    case 'bright':
      return 'is washed out by glare. Tilt the page away from the light or turn off the flash.';
    case 'small':
      return 'is very small, so the writing may be too tiny to read. Move closer so the page fills the photo.';
  }
}

/** Browser only: decodes a file and checks it. Returns null if it can't be decoded (e.g. HEIC outside Safari). */
export async function checkPhotoClarity(file: File): Promise<ClarityResult | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, CLARITY_SIDE / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, w, h);
    const original = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const gray = new Uint8ClampedArray(w * h);
    for (let i = 0, p = 0; p < gray.length; i += 4, p++) {
      gray[p] = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
    }
    return assessClarity(gray, w, h, original);
  } catch {
    return null;
  }
}
