/**
 * Upload clarity check (blurry / dark / washed-out / tiny photos).
 * Run: npx tsx scripts/test-clarity.ts
 */
import sharp from 'sharp';
import { assessClarity, clarityMessage, CLARITY_SIDE } from '../src/lib/upload/clarity';
import { isMobileDevice } from '../src/lib/upload/device';

let passed = 0;
let failed = 0;
function assert(cond: unknown, name: string) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}`); }
}

/** A fake notebook page: ruled lines and handwriting-like text. */
async function page(width = 1600, height = 900, ink = '#1a237e', paper = '#f4f1ea') {
  const lines = Array.from({ length: 14 }, (_, i) => `<line x1="0" x2="${width}" y1="${60 + i * 60}" y2="${60 + i * 60}" stroke="#9fb3c8" stroke-width="2"/>`).join('');
  const text = Array.from({ length: 12 }, (_, i) => `<text x="80" y="${105 + i * 60}" font-size="38" font-family="serif" fill="${ink}">Lexical analysis converts source code into tokens ${i}</text>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${paper}"/>${lines}${text}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 85 }).toBuffer();
}

async function check(buf: Buffer) {
  const meta = await sharp(buf).metadata();
  const { data, info } = await sharp(buf).resize({ width: CLARITY_SIDE, height: CLARITY_SIDE, fit: 'inside' }).grayscale().raw().toBuffer({ resolveWithObject: true });
  return assessClarity(data, info.width, info.height, { width: meta.width!, height: meta.height! });
}

(async () => {
  console.log('\nClarity');
  const sharpPage = await page();
  const ok = await check(sharpPage);
  assert(ok.ok && ok.problem === null, `A sharp page passes (sharpness ${ok.sharpness})`);
  const slight = await check(await sharp(sharpPage).blur(1).jpeg().toBuffer());
  assert(slight.ok, `A slightly soft but readable page passes (sharpness ${slight.sharpness})`);
  const blurry = await check(await sharp(sharpPage).blur(4).jpeg().toBuffer());
  assert(!blurry.ok && blurry.problem === 'blurry', `A blurry page is caught (sharpness ${blurry.sharpness})`);
  const dark = await check(await sharp(sharpPage).linear(0.25, 0).jpeg().toBuffer());
  assert(!dark.ok && dark.problem === 'dark', `A dark photo is caught (brightness ${dark.brightness})`);
  const glare = await check(await sharp(sharpPage).linear(0.3, 200).jpeg().toBuffer());
  assert(!glare.ok && glare.problem === 'bright', `A washed-out photo is caught (brightness ${glare.brightness})`);
  const tiny = await check(await page(500, 300));
  assert(!tiny.ok && tiny.problem === 'small', 'A tiny photo is caught');
  const flat = new Uint8Array(100 * 100).fill(180);
  assert(assessClarity(flat, 100, 100, { width: 2000, height: 2000 }).problem === 'blurry', 'A blank, featureless frame counts as blurry');
  assert(['blurry', 'dark', 'bright', 'small'].every((p) => clarityMessage(p as never).length > 20), 'Every problem has advice for the retake');

  console.log('\nCamera only on phones and tablets');
  const iphone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', maxTouchPoints: 5, coarsePointer: true };
  const android = { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36', maxTouchPoints: 5, coarsePointer: true };
  const ipad = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', maxTouchPoints: 5, coarsePointer: true };
  const mac = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', maxTouchPoints: 0, coarsePointer: false };
  const windows = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36', maxTouchPoints: 0, coarsePointer: false };
  const touchLaptop = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36', maxTouchPoints: 10, coarsePointer: false };
  assert(isMobileDevice(iphone) && isMobileDevice(android), 'Phones get the camera');
  assert(isMobileDevice(ipad), 'iPads (which report a Mac browser) get the camera');
  assert(!isMobileDevice(mac) && !isMobileDevice(windows), 'Computers do not');
  assert(!isMobileDevice(touchLaptop), 'Touchscreen laptops with a mouse do not');
  assert(isMobileDevice({ ...windows, userAgentDataMobile: true }), 'A browser that reports itself as mobile does');

  console.log(`\nClarity Test Results: ${passed} passed, ${failed} failed.`);
  if (failed) process.exit(1);
})();
