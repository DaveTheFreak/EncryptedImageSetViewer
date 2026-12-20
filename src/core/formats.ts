/**
 * Central registry of the image formats the app supports. Each format owns ONE
 * entry here with all of its logic — codec tag, file extensions, whether it
 * is accepted as an Encrypt Set source, photo-like flag (size estimation),
 * header dimension sniffer, and decoder. Adding a new format = adding one
 * entry (plus its decode module, if it needs one).
 *
 * Officially supported for decoding: JPEG XL, HEIC/HEIF, AVIF, JPEG, PNG.
 * The 'other' entry is a fallback for legacy packages and files the browser
 * may decode natively — never produced by the Encrypt Set UI.
 */
import { decodeJxlWithBackend, type RawImage } from './jxl.js';
import { sniffIsoBmff, sniffJpeg, sniffPng, type Dims } from './imagedims.js';
// NOTE: heic.ts / avif.ts are imported dynamically inside their decode handlers
// so the big WASM bundles (libheif, libavif) are NOT compiled at app startup —
// they load as separate chunks only when a HEIC/AVIF is actually decoded.

/** How an entry's plaintext bytes are encoded inside a .jxlp package (index codec byte). */
export type EntryCodec = 'jxl' | 'png' | 'jpeg' | 'heic' | 'avif' | 'other';

export interface DecodedFormat {
  image: RawImage;
  /** which decoder produced the pixels ('native' | 'wasm' | 'browser') — diagnostics only */
  backend: string;
}

export interface FormatHandler {
  codec: EntryCodec;
  /** short human-readable name, used in UI hints */
  label: string;
  /** lowercase file extensions (with dot) that map to this codec */
  extensions: string[];
  /** accepted when picking/dropping images into Encrypt Set */
  accepted: boolean;
  /** photo-like content — drives the size-estimation compression ratio */
  photo: boolean;
  /** header dimension sniffer (null = not implemented; estimate falls back to file size) */
  sniffDims: ((head: Uint8Array, tail?: Uint8Array) => Dims | null) | null;
  /** decode stored bytes to RGBA pixels (runs in the worker); maxLongEdge caps the result for viewing */
  decode: (buffer: ArrayBuffer, maxLongEdge?: number) => Promise<DecodedFormat>;
}

/** Formats decoded by the browser's own image pipeline (createImageBitmap). */
async function decodeViaBrowserBitmap(buffer: ArrayBuffer, maxLongEdge?: number, sniff?: (b: Uint8Array) => Dims | null): Promise<DecodedFormat> {
  // When a cap is set and the header tells us the source exceeds it, decode
  // DIRECTLY at the target size in a single createImageBitmap call — JPEG in
  // particular decodes DCT-scaled, so this skips the full-res decode entirely.
  // (Decoding full-res first and resizing in a second pass was slower than no
  // cap at all for large photos.)
  let bmp: ImageBitmap;
  const dims = maxLongEdge && sniff ? sniff(new Uint8Array(buffer)) : null;
  if (dims && Math.max(dims.width, dims.height) > maxLongEdge!) {
    const scale = maxLongEdge! / Math.max(dims.width, dims.height);
    bmp = await createImageBitmap(new Blob([buffer]), {
      resizeWidth: Math.max(1, Math.round(dims.width * scale)),
      resizeHeight: Math.max(1, Math.round(dims.height * scale)),
      resizeQuality: 'medium',
    });
  } else {
    bmp = await createImageBitmap(new Blob([buffer]));
    // fallback when the header couldn't be sniffed: downscale in a second pass
    if (maxLongEdge) {
      const long = Math.max(bmp.width, bmp.height);
      if (long > maxLongEdge) {
        const scale = maxLongEdge / long;
        const small = await createImageBitmap(bmp, {
          resizeWidth: Math.max(1, Math.round(bmp.width * scale)),
          resizeHeight: Math.max(1, Math.round(bmp.height * scale)),
          resizeQuality: 'medium',
        });
        bmp.close();
        bmp = small;
      }
    }
  }
  const w = bmp.width;
  const h = bmp.height;
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bmp.close();
    throw new Error('No 2D context for browser image decode');
  }
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return { image: { width: w, height: h, data: ctx.getImageData(0, 0, w, h).data }, backend: 'browser' };
}

export const FORMATS: readonly FormatHandler[] = [
  {
    codec: 'jxl',
    label: 'JPEG XL',
    extensions: ['.jxl'],
    accepted: true,
    photo: false,
    sniffDims: null, // JXL entries are decoded anyway; estimate falls back to file size
    decode: async (buffer) => {
      const r = await decodeJxlWithBackend(buffer);
      return { image: r.image, backend: r.backend };
    },
  },
  {
    codec: 'heic',
    label: 'HEIC/HEIF',
    extensions: ['.heic', '.heif'],
    accepted: true,
    photo: true,
    sniffDims: sniffIsoBmff,
    decode: async (buffer) => {
      const { decodeHeic } = await import('./heic.js');
      return { image: await decodeHeic(buffer), backend: 'wasm' };
    },
  },
  {
    codec: 'avif',
    label: 'AVIF',
    extensions: ['.avif'],
    accepted: true,
    photo: true,
    sniffDims: sniffIsoBmff,
    // browser-accelerated first, WASM libavif fallback — same pattern as JXL
    decode: async (buffer) => {
      const { decodeAvifWithBackend } = await import('./avif.js');
      const r = await decodeAvifWithBackend(buffer);
      return { image: r.image, backend: r.backend };
    },
  },
  {
    codec: 'jpeg',
    label: 'JPEG',
    extensions: ['.jpg', '.jpeg'],
    accepted: true,
    photo: true,
    sniffDims: sniffJpeg,
    decode: (buffer, maxLongEdge) => decodeViaBrowserBitmap(buffer, maxLongEdge, sniffJpeg),
  },
  {
    codec: 'png',
    label: 'PNG',
    extensions: ['.png'],
    accepted: true,
    photo: false,
    sniffDims: sniffPng,
    decode: (buffer, maxLongEdge) => decodeViaBrowserBitmap(buffer, maxLongEdge, sniffPng),
  },
  {
    codec: 'other',
    label: 'other',
    extensions: [], // never produced by the UI; legacy packages may contain these
    accepted: false,
    photo: false,
    sniffDims: null,
    decode: decodeViaBrowserBitmap,
  },
];

const OTHER_FORMAT = FORMATS[FORMATS.length - 1];

/** Handler for a package codec tag (falls back to 'other'). */
export function formatForCodec(codec: EntryCodec): FormatHandler {
  return FORMATS.find((f) => f.codec === codec) ?? OTHER_FORMAT;
}

/** Handler for a file name (by extension), or null when no registered format matches. */
export function formatForFileName(name: string): FormatHandler | null {
  const lower = name.toLowerCase();
  return FORMATS.find((f) => f.extensions.some((ext) => lower.endsWith(ext))) ?? null;
}

/** Codec tag for a file stored in place, from its extension (MIME types are unreliable). */
export function codecFromFileName(name: string): EntryCodec {
  return formatForFileName(name)?.codec ?? 'other';
}

/** Canonical file extension (with dot) for a stored codec; null for 'other'. */
export function extensionForCodec(codec: EntryCodec): string | null {
  const exts = formatForCodec(codec).extensions;
  return exts.length > 0 ? exts[0] : null;
}

/** All extensions accepted when picking/dropping images into Encrypt Set. */
export function acceptedExtensions(): string[] {
  return FORMATS.filter((f) => f.accepted).flatMap((f) => f.extensions);
}

/** Comma-separated list of accepted format labels, for UI hints and error toasts. */
export function acceptedFormatsHint(): string {
  return FORMATS.filter((f) => f.accepted).map((f) => f.label).join(', ');
}

/** True when the file name belongs to a photo-like format (size estimation). */
export function isPhotoFileName(name: string): boolean {
  return formatForFileName(name)?.photo ?? false;
}
