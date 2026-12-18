/**
 * HEIC/HEIF decode wrapper around heic-decode (libheif WASM, bundled as
 * base64 so it works identically in the browser, workers and Node tests —
 * no separate .wasm asset to serve). Only decoding is supported; encoding
 * stays JPEG XL / in-place (see the Encrypt Set mode dropdown).
 */
import decode from 'heic-decode';

import type { RawImage } from './jxl.js';

/** Decode a HEIC/HEIF file from memory into RGBA pixels (first image). */
export async function decodeHeic(buffer: ArrayBuffer): Promise<RawImage> {
  const res = await decode({ buffer: new Uint8Array(buffer) });
  return { width: res.width, height: res.height, data: res.data };
}

/** True for HEIC/HEIF file names (extension-based, like the rest of the app). */
export function isHeicFileName(name: string): boolean {
  return /\.hei[cf]$/i.test(name);
}
