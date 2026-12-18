/**
 * Estimated .jxlp package size ("Estimated Size" in the Encrypt Set view).
 * DOM-free and unit-tested. This is a heuristic, not a guarantee:
 *
 *  - Save in place: the stored bytes are the original file, so the entry
 *    size is known exactly (file size on disk / stored byteLength when editing).
 *  - Convert to JPEG XL: estimate from pixel count (after the app's
 *    MAX_ENCODE_PIXELS encode budget, see jxl.ts) times a compression ratio:
 *      lossless  — photo-like sources (jpeg/avif/heic): ~0.30 of raw RGBA
 *                  (measured on the bundled libjxl with real 8K photos),
 *                  graphics (png/webp/gif/bmp): ~0.12
 *      lossy     — bits-per-pixel model bpp = max(0.05, (q/100)^2 * 8), so
 *                  q=100 ≈ 8 bpp, q=75 ≈ 4.5 bpp, q=50 ≈ 2 bpp, q=25 ≈ 0.5 bpp
 *
 * Plus fixed overhead: 24-byte nonce + 8-byte length + 16-byte Poly1305 tag per
 * entry (48 B), header/index (~64 B + ~40 B per entry) and the encrypted
 * thumbnail (~0.5 MB at 1280 px).
 */

import { formatForFileName } from './formats.js';
import { MAX_ENCODE_PIXELS, has64BitEncoder } from './jxl.js';

export type EstimateMode = 'store' | 'jxl';

export interface EstimateItem {
  /** Original file size in bytes (new files), or stored byteLength (existing entries). */
  fileSize: number;
  /** Pixel dimensions when known (from the header sniff); capped at MAX_ENCODE_PIXELS. */
  width?: number;
  height?: number;
  /** True for photo-like source formats (jpeg/avif/heic), false for graphics. */
  photo: boolean;
  /** True when this item is an already-encoded entry reused from an open set (edit mode). */
  isStoredEntry?: boolean;
}

/** Per-entry container overhead: nonce + length + Poly1305 tag. */
export const ENTRY_OVERHEAD_BYTES = 24 + 8 + 16;

/** Fixed package overhead: header + salt + thumbnail slot (~0.5 MB allowance). */
export const PACKAGE_OVERHEAD_BYTES = 64 + 512 * 1024;

/** Photo-like detection comes from the format registry (jpeg/heic/avif are photo formats). */
export function isPhotoFileName(name: string): boolean {
  return formatForFileName(name)?.photo ?? false;
}

function effectivePixels(width: number, height: number): number {
  // uncapped when the 64-bit memory64 encoder is available in this browser
  const budget = has64BitEncoder() ? Number.MAX_SAFE_INTEGER : MAX_ENCODE_PIXELS;
  const scale = Math.min(1, Math.sqrt(budget / (width * height)));
  return Math.max(1, Math.floor(width * scale)) * Math.max(1, Math.floor(height * scale));
}

/** Estimated stored bytes for one image under the chosen mode. */
export function estimateEntryBytes(item: EstimateItem, mode: EstimateMode, lossless: boolean, quality: number): number {
  if (mode === 'store') return item.fileSize;
  if (item.isStoredEntry) {
    // re-encoding an already-encoded entry: lossless JXL->JXL lands near the
    // stored size; lossy scales it down by the quality factor
    return item.fileSize * (lossless ? 1.0 : Math.max(0.05, (quality / 100) ** 2));
  }
  let pixels: number;
  if (item.width && item.height) {
    pixels = effectivePixels(item.width, item.height);
  } else {
    // no dimensions known: assume ~4 bytes/pixel raw for photos, less for graphics
    pixels = Math.floor(item.fileSize / (item.photo ? 4 : 12));
  }
  const raw = pixels * 4;
  if (lossless) {
    return raw * (item.photo ? 0.30 : 0.12);
  }
  const q = Math.max(1, Math.min(100, Math.round(quality)));
  const bpp = Math.max(0.05, (q / 100) ** 2 * 8);
  return raw * (bpp / 8);
}

/** Estimated total .jxlp package size in bytes, including container overhead. */
export function estimatePackageBytes(items: EstimateItem[], mode: EstimateMode, lossless: boolean, quality: number): number {
  let total = PACKAGE_OVERHEAD_BYTES + 40 * items.length; // index entries
  for (const item of items) {
    total += estimateEntryBytes(item, mode, lossless, quality) + ENTRY_OVERHEAD_BYTES;
  }
  return Math.ceil(total);
}

/** Human-readable size (MB with one decimal, KB below 1 MB). */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
