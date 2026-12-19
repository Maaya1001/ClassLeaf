/**
 * Whether this browser is a phone or tablet, so the upload screen offers
 * "Take photo" (which opens the camera) only where there is one to open.
 * On a computer the same button just opens a file picker, so it is hidden.
 */
export interface DeviceHints {
  userAgent: string;
  maxTouchPoints: number;
  /** matchMedia('(pointer: coarse)'): the main pointer is a finger. */
  coarsePointer: boolean;
  /** navigator.userAgentData.mobile, where the browser has it (Chromium). */
  userAgentDataMobile?: boolean;
}

export function isMobileDevice(d: DeviceHints): boolean {
  if (d.userAgentDataMobile === true) return true;
  if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(d.userAgent)) return true;
  // iPadOS reports a Mac browser; a Mac with no touch screen has 0 touch points.
  if (/Macintosh/.test(d.userAgent) && d.maxTouchPoints > 1) return true;
  // Other tablets: touch is the main pointer (touch laptops still report a mouse).
  return d.coarsePointer && d.maxTouchPoints > 0;
}

export function currentDeviceHints(): DeviceHints {
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  return {
    userAgent: nav.userAgent,
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    coarsePointer: typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches,
    userAgentDataMobile: nav.userAgentData?.mobile,
  };
}
