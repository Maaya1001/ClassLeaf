import sharp from 'sharp';

/**
 * Tunable quality gate threshold constants.
 * These can be adjusted based on camera hardware and lighting environments.
 */
export const QUALITY_THRESHOLDS = {
  /**
   * Minimum variance of Laplacian for an image to be considered in-focus.
   * Images below this score are severely blurred and difficult for OCR models to decipher.
   * Phone cameras with light motion blur or soft focus typically score 20-35, while
   * unreadable smudges score < 15. Tuned to 20 to prevent false rejections of legitimate notes.
   */
  MIN_BLUR_SCORE: 20,

  /**
   * Minimum average brightness (0-255 scale).
   * Images below this score are severely underexposed or in near total shadow.
   */
  MIN_BRIGHTNESS: 20,

  /**
   * Maximum average brightness (0-255 scale).
   * Images above this score suffer from direct flash glare or total washout.
   */
  MAX_BRIGHTNESS: 252,
} as const;

export interface QualityGateOptions {
  minBlurScore?: number;
  minBrightness?: number;
  maxBrightness?: number;
}

export type QualityStatus = 'passed' | 'flagged' | 'rejected';

export interface QualityGateResult {
  passed: boolean;
  qualityStatus: QualityStatus;
  blurScore: number;
  brightness: number;
  reason?: 'image_too_blurry' | 'image_too_dark' | 'image_too_bright';
  friendlyMessage?: string;
  technicalDetails?: string;
}

/**
 * Stage 2: Quality Gate
 * 
 * Computes:
 * 1. Brightness: mean grayscale luminance (0-255).
 * 2. Blur Score: variance of the 2D Laplacian operator.
 * 
 * If criteria fail, rejects early with an actionable, student-friendly message
 * before costly LLM extraction calls are made.
 */
export async function assessImageQuality(
  imageBuffer: Buffer,
  options: QualityGateOptions = {}
): Promise<QualityGateResult> {
  const minBlurScore = options.minBlurScore ?? QUALITY_THRESHOLDS.MIN_BLUR_SCORE;
  const minBrightness = options.minBrightness ?? QUALITY_THRESHOLDS.MIN_BRIGHTNESS;
  const maxBrightness = options.maxBrightness ?? QUALITY_THRESHOLDS.MAX_BRIGHTNESS;

  // 1. Calculate Average Brightness from raw grayscale pixels
  const { data: grayPixels } = await sharp(imageBuffer)
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let sumBrightness = 0;
  const totalPixels = grayPixels.length;
  for (let i = 0; i < totalPixels; i++) {
    sumBrightness += grayPixels[i];
  }
  const meanBrightness = totalPixels > 0 ? sumBrightness / totalPixels : 128;

  // 2. Calculate Blur Score using Variance of the Laplacian
  // A 3x3 Laplacian convolution kernel with an offset of 128 captures edge gradients.
  // In sharp images with crisp handwriting edges, pixel variance around 128 is high.
  // In blurry/smeared images, gradients are weak and pixel variance is low.
  const { data: laplacianPixels } = await sharp(imageBuffer)
    .grayscale()
    .convolve({
      width: 3,
      height: 3,
      kernel: [
        0, 1, 0,
        1, -4, 1,
        0, 1, 0,
      ],
      scale: 1,
      offset: 128,
    })
    .raw()
    .toBuffer({ resolveWithObject: true });

  let sumLaplacian = 0;
  const laplacianCount = laplacianPixels.length;
  for (let i = 0; i < laplacianCount; i++) {
    sumLaplacian += laplacianPixels[i];
  }
  const meanLaplacian = laplacianCount > 0 ? sumLaplacian / laplacianCount : 128;

  let sumVariance = 0;
  for (let i = 0; i < laplacianCount; i++) {
    const diff = laplacianPixels[i] - meanLaplacian;
    sumVariance += diff * diff;
  }
  const blurScore = laplacianCount > 0 ? sumVariance / laplacianCount : 0;

  // 3. Evaluate criteria against thresholds
  if (meanBrightness < minBrightness) {
    return {
      passed: false,
      qualityStatus: 'rejected',
      blurScore: Math.round(blurScore * 10) / 10,
      brightness: Math.round(meanBrightness * 10) / 10,
      reason: 'image_too_dark',
      friendlyMessage:
        'This page is too dark to read handwritten notes. Please turn on a desk lamp or photograph in daylight, then retake the page.',
      technicalDetails: `Brightness ${meanBrightness.toFixed(1)} < threshold ${minBrightness}`,
    };
  }

  if (meanBrightness > maxBrightness) {
    return {
      passed: false,
      qualityStatus: 'rejected',
      blurScore: Math.round(blurScore * 10) / 10,
      brightness: Math.round(meanBrightness * 10) / 10,
      reason: 'image_too_bright',
      friendlyMessage:
        'This page photo has excessive glare or overexposure. Please angle your camera away from direct flash or lamp reflections and retake.',
      technicalDetails: `Brightness ${meanBrightness.toFixed(1)} > threshold ${maxBrightness}`,
    };
  }

  if (blurScore < minBlurScore) {
    return {
      passed: false,
      qualityStatus: 'rejected',
      blurScore: Math.round(blurScore * 10) / 10,
      brightness: Math.round(meanBrightness * 10) / 10,
      reason: 'image_too_blurry',
      friendlyMessage:
        'The page photo is too blurry to reliably read handwritten text. Please hold your phone steady and retake the page flat in good lighting.',
      technicalDetails: `Blur score ${blurScore.toFixed(1)} < threshold ${minBlurScore}`,
    };
  }

  return {
    passed: true,
    qualityStatus: 'passed',
    blurScore: Math.round(blurScore * 10) / 10,
    brightness: Math.round(meanBrightness * 10) / 10,
  };
}
