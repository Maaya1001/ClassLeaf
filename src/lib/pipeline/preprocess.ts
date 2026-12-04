import sharp from 'sharp';

export interface PreprocessOptions {
  maxWidth?: number;
  maxHeight?: number;
  quality?: number;
}

export interface PreprocessResult {
  buffer: Buffer;
  width: number;
  height: number;
  format: string;
  originalSize: number;
  processedSize: number;
}

/**
 * Stage 1: Preprocess Image
 * 
 * - Auto-rotates using EXIF orientation metadata.
 * - Resizes large smartphone camera images to fit within max dimensions (default 1536x1536).
 * - Normalizes dynamic range and boosts contrast to make handwritten strokes clear.
 * - Outputs clean JPEG buffer for downstream OCR and quality inspection.
 */
export async function preprocessImage(
  inputBuffer: Buffer,
  options: PreprocessOptions = {}
): Promise<PreprocessResult> {
  const { maxWidth = 1536, maxHeight = 1536, quality = 85 } = options;
  const originalSize = inputBuffer.length;

  const image = sharp(inputBuffer);

  // 1. Auto-rotate based on EXIF orientation tag
  // 2. Resize to max dimensions preserving aspect ratio without enlargement
  // 3. Normalize contrast (stretching luminances to full dynamic range)
  // 4. Output as optimized JPEG
  const processed = image
    .rotate()
    .resize({
      width: maxWidth,
      height: maxHeight,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .normalize()
    .jpeg({
      quality,
      mozjpeg: true,
    });

  const { data, info } = await processed.toBuffer({ resolveWithObject: true });

  return {
    buffer: data,
    width: info.width,
    height: info.height,
    format: 'jpeg',
    originalSize,
    processedSize: data.length,
  };
}
