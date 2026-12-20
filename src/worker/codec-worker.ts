/**
 * Codec/crypto worker. Two roles, routed by the main-thread WorkerPool:
 *  - "store" (one per pool): holds raw packages, derives keys, decrypts
 *    entries. Kept single so the package bytes exist only once in memory.
 *  - "compute" (the rest): pure decode/encode/PNG work on buffers handed
 *    to them. Never see keys or package structure.
 * Decrypted/decoded data lives here in memory only and is wiped on 'clear'.
 */
import {
  parsePackage,
  openPackageIndex,
  decryptEntry,
  decryptThumbnail,
  buildPackage,
  NONCE_LENGTH,
  type ParsedPackage,
  type PackageIndexEntry,
  type PackageImageInput,
} from '../core/package.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { decodeJxl, decodeJxlWithBackend, encodeJxl, releaseEncoderMemory, buildEncodeAttempts, setNativeJxlEnabled, encodeScaleForPixels, maxEncodePixels, probeEncoder64, setEncoder64Allowed, has64BitEncoder, type RawImage, type JxlEncodeOptions } from '../core/jxl.js';

import { formatForCodec, formatForFileName, type EntryCodec } from '../core/formats.js';
import { sha256 } from 'hash-wasm';
import { encodePng } from '../core/png.js';
import { zeroize } from '../core/bytes.js';
import { AuthenticationError, MalformedPackageError } from '../core/errors.js';

interface PkgState {
  kind: 'pkg';
  parsed: ParsedPackage;
  key: Uint8Array | null;
  index: PackageIndexEntry[] | null;
}

interface LooseState {
  kind: 'loose';
  raw: ArrayBuffer;
}

const store = new Map<string, PkgState | LooseState>();

/** Viewing-decode cap (long edge, px) from Settings "Max decoding resolution"; 0 = unlimited (full resolution). */
let maxDecodeLongEdge = 0;

type Request =
  | { id: number; type: 'importPackage'; packageId: string; raw: ArrayBuffer }
  | { id: number; type: 'tryPassword'; packageId: string; password: Uint8Array }
  | { id: number; type: 'wrapLoose'; packageId: string; raw: ArrayBuffer }
  | { id: number; type: 'removePackage'; packageId: string }
  | { id: number; type: 'fingerprint'; raw: ArrayBuffer }
  | { id: number; type: 'decryptEntry'; packageId: string; entryIndex: number }
  | { id: number; type: 'readLoose'; packageId: string }
  | { id: number; type: 'decodeJxl'; buffer: ArrayBuffer }
  | { id: number; type: 'decodeImage'; buffer: ArrayBuffer; codec: EntryCodec; fileName: string }
  | { id: number; type: 'decodeAndPng'; buffer: ArrayBuffer; codec?: EntryCodec; fileName?: string }
  | { id: number; type: 'encodeSource'; fileName: string; raw: ArrayBuffer; options: JxlEncodeOptions }
  | { id: number; type: 'encodeThumbnail'; fileName: string; raw: ArrayBuffer }
  | { id: number; type: 'decryptThumbnail'; packageId: string }
  | { id: number; type: 'saveCurrentThumb'; packageId: string; entryIndex: number }
  | { id: number; type: 'loadCurrentThumb'; packageId: string; nonce: ArrayBuffer; cipher: ArrayBuffer }
  | { id: number; type: 'buildPackage'; images: PackageImageInput[]; password: Uint8Array; thumbnail?: ArrayBuffer }
  | { id: number; type: 'probeEncoder64' }
  | { id: number; type: 'setEncoder64Allowed'; allowed: boolean }
  | { id: number; type: 'setMaxDecodeRes'; value: number }
  | { id: number; type: 'resetEncoder' }
  | { id: number; type: 'setNativeJxl'; enabled: boolean }
  | { id: number; type: 'calibrate' }
  | { id: number; type: 'clear' };

type Response =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string; code?: 'auth' | 'malformed' };

const scope = globalThis as unknown as {
  onmessage: ((e: MessageEvent<Request>) => void) | null;
  postMessage: (msg: Response, transfer?: Transferable[]) => void;
};

function reply(id: number, result: unknown, transfer: Transferable[] = []): void {
  scope.postMessage({ id, ok: true, result }, transfer);
}

function fail(id: number, error: string, code?: 'auth' | 'malformed'): void {
  scope.postMessage({ id, ok: false, error, code });
}

/**
 * Encode pixel budget: the image is downscaled (aspect preserved) so its pixel
 * count is at most MAX_ENCODE_PIXELS BEFORE the encoder ever sees it — running
 * the 2 GB-capped WASM encoder on a larger image aborts the module. See
 * jxl.ts for the measured ceiling (16 MP ok, 24 MP aborts at any effort).
 */
const MIN_FALLBACK_SCALE = 0.35; // below this, accept a lossy encode instead

/** This worker's measured encoder throughput at effort 7 (MP/s), set by 'calibrate'. */
let mpPerSecAtEffort7 = 0;

/** Deterministic photo-like pattern used to calibrate encoder speed. */
function synthPhoto(w: number, h: number, seed: number): RawImage {
  const data = new Uint8ClampedArray(w * h * 4);
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const g = 32;
  const gw = Math.ceil(w / g) + 2, gh = Math.ceil(h / g) + 2;
  const grid = new Float32Array(gw * gh);
  for (let i = 0; i < grid.length; i++) grid[i] = rnd();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gx = x / g, gy = y / g;
      const x0 = Math.floor(gx), y0 = Math.floor(gy);
      const fx = gx - x0, fy = gy - y0;
      const i00 = grid[y0 * gw + x0], i10 = grid[y0 * gw + x0 + 1];
      const i01 = grid[(y0 + 1) * gw + x0], i11 = grid[(y0 + 1) * gw + x0 + 1];
      const v = (i00 * (1 - fx) + i10 * fx) * (1 - fy) + (i01 * (1 - fx) + i11 * fx) * fy;
      const o = (y * w + x) * 4;
      data[o] = v * 255;
      data[o + 1] = ((x / w) * 0.5 + v * 0.5) * 255;
      data[o + 2] = ((y / h) * 0.5 + (1 - v) * 0.5) * 255;
      data[o + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

/** Downscale by the given factor (aspect preserved, high quality). */
function downscaleRaw(img: RawImage, scale: number): RawImage {
  if (scale >= 1) return img;
  const w = Math.max(1, Math.floor(img.width * scale));
  const h = Math.max(1, Math.floor(img.height * scale));
  const src = new OffscreenCanvas(img.width, img.height);
  const sctx = src.getContext('2d');
  if (!sctx) return img;
  sctx.putImageData(new ImageData(img.data as Uint8ClampedArray<ArrayBuffer>, img.width, img.height), 0, 0);
  const dst = new OffscreenCanvas(w, h);
  const dctx = dst.getContext('2d');
  if (!dctx) return img;
  dctx.imageSmoothingQuality = 'high';
  dctx.drawImage(src, 0, 0, w, h);
  const out = dctx.getImageData(0, 0, w, h);
  return { width: w, height: h, data: out.data };
}

/**
 * Decode an image source file (any browser-decodable format, or .jxl) to raw
 * RGBA. When maxLongEdge is given and the image is larger, the bitmap is
 * drawn directly into a downscaled canvas — the full-resolution pixels are
 * never materialized, which keeps peak memory low for 8K sources.
 */
/**
 * Resolve the format handler for a stored entry: by codec tag when present
 * (upgraded by file extension when the tag is 'other'), else by file
 * extension, else JXL — the legacy default for codec-less v1-v3 entries.
 */
function handlerForEntry(codec: EntryCodec | undefined, fileName: string) {
  const byName = formatForFileName(fileName);
  let fmt = codec ? formatForCodec(codec) : (byName ?? formatForCodec('jxl'));
  if (fmt.codec === 'other' && byName) fmt = byName;
  return fmt;
}

/**
 * Decode an image source file via its registered format handler (JXL codec,
 * HEIC/AVIF decoders, or the browser's image decoder for PNG/JPEG/...).
 * When maxLongEdge is given and the image is larger, the bitmap is drawn
 * directly into a downscaled canvas — the full-resolution pixels are never
 * materialized, which keeps peak memory low for 8K sources.
 */
async function decodeSource(fileName: string, raw: ArrayBuffer, maxLongEdge?: number): Promise<{ image: RawImage; sourceWidth: number; sourceHeight: number }> {
  const fmt = formatForFileName(fileName) ?? formatForCodec('other');
  const { image: img } = await fmt.decode(raw.slice(0));
  const sourceWidth = img.width, sourceHeight = img.height;
  if (maxLongEdge) {
    const scale = Math.min(1, maxLongEdge / Math.max(img.width, img.height));
    return { image: downscaleRaw(img, scale), sourceWidth, sourceHeight };
  }
  return { image: img, sourceWidth, sourceHeight };
}

/**
 * Encode with a size guard: oversized images are downscaled to the budget
 * first; if the encoder still aborts at that size, shrink progressively
 * (x0.8 steps) until it fits, so even huge sets always finish lossless.
 * Only below MIN_FALLBACK_SCALE do we accept a lossy encode as last resort.
 */
async function encodeWithFallback(img: RawImage, options: JxlEncodeOptions): Promise<{ buffer: ArrayBuffer; downscaledTo?: { width: number; height: number }; lossy: boolean }> {
  // pixel count capped at the active encode budget (uncapped when the 64-bit
  // memory64 encoder is available in this browser) before the first attempt
  let scale = encodeScaleForPixels(img.width, img.height, await maxEncodePixels());
  let work = downscaleRaw(img, scale);
  for (;;) {
    const downscaledTo = scale < 1 ? { width: work.width, height: work.height } : undefined;
    try {
      const buffer = await encodeJxl(work, options);
      return { buffer, downscaledTo, lossy: false };
    } catch {
      if (scale <= MIN_FALLBACK_SCALE) {
        // last resort at the smallest size: lossy low effort
        const buffer = await encodeJxl(work, { lossless: false, quality: options.quality, effort: 1 });
        return { buffer, downscaledTo, lossy: true };
      }
      scale *= 0.8;
      work = downscaleRaw(work, 0.8);
    }
  }
}

async function handle(req: Request): Promise<void> {
  switch (req.type) {
    case 'importPackage': {
      try {
        const parsed = parsePackage(req.raw);
        store.set(req.packageId, { kind: 'pkg', parsed, key: null, index: null });
        reply(req.id, { count: parsed.imageCount });
      } catch (err) {
        if (err instanceof MalformedPackageError) fail(req.id, 'Malformed package', 'malformed');
        else fail(req.id, String(err));
      }
      return;
    }
    case 'tryPassword': {
      const state = store.get(req.packageId);
      if (!state || state.kind !== 'pkg') {
        fail(req.id, 'Unknown package');
        return;
      }
      try {
        const { key, index } = await openPackageIndex(state.parsed, req.password);
        state.key = key;
        state.index = index.entries;
        reply(req.id, { entries: index.entries });
      } catch (err) {
        if (err instanceof AuthenticationError) fail(req.id, 'Authentication failed', 'auth');
        else if (err instanceof MalformedPackageError) fail(req.id, 'Malformed package', 'malformed');
        else fail(req.id, String(err));
      }
      return;
    }
    case 'wrapLoose': {
      store.set(req.packageId, { kind: 'loose', raw: req.raw });
      reply(req.id, { count: 1 });
      return;
    }
    case 'decryptEntry': {
      const state = store.get(req.packageId);
      if (!state || state.kind !== 'pkg') {
        fail(req.id, 'Unknown package');
        return;
      }
      if (!state.key || !state.index) {
        fail(req.id, 'Package is locked', 'auth');
        return;
      }
      try {
        const plain = decryptEntry(state.parsed, req.entryIndex, state.key);
        // integrity cross-check: decrypted size must match the index entry
        if (plain.length !== state.index[req.entryIndex].byteLength) {
          throw new MalformedPackageError('entry length mismatch');
        }
        const meta = state.index[req.entryIndex];
        const buffer = plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength) as ArrayBuffer;
        reply(req.id, { buffer, codec: meta.codec, fileName: meta.fileName }, [buffer]);
      } catch (err) {
        if (err instanceof AuthenticationError) fail(req.id, 'Authentication failed', 'auth');
        else if (err instanceof MalformedPackageError) fail(req.id, 'Malformed package', 'malformed');
        else fail(req.id, String(err));
      }
      return;
    }
    case 'readLoose': {
      const state = store.get(req.packageId);
      if (!state || state.kind !== 'loose') {
        fail(req.id, 'Unknown loose image');
        return;
      }
      const buffer = state.raw.slice(0);
      reply(req.id, { buffer }, [buffer]);
      return;
    }
    case 'decodeJxl': {
      try {
        const t0 = performance.now();
        const { image, backend } = await decodeJxlWithBackend(req.buffer);
        const decodeMs = Math.round(performance.now() - t0);
        const data = image.data;
        reply(req.id, { width: image.width, height: image.height, data, backend, decodeMs }, [data.buffer as ArrayBuffer]);
      } catch (err) {
        fail(req.id, String(err));
      }
      return;
    }
    /**
     * Decode a stored entry of any registered format via its own handler:
     * JXL (native-first/WASM), HEIC (libheif WASM), AVIF (native-first/WASM),
     * PNG/JPEG/other (browser image decoder).
     */
    case 'decodeImage': {
      try {
        const t0 = performance.now();
        const fmt = handlerForEntry(req.codec, req.fileName);
        // VIEWING decode is capped at the Settings "Max decoding resolution"
        // (0 = unlimited: original resolution). The viewer scales to fit the
        // window itself (fullscreen or windowed), so the displayed size is
        // always correct regardless of decode size. Export (decodeAndPng)
        // always stays full-resolution.
        const { image, backend } = await fmt.decode(req.buffer, maxDecodeLongEdge > 0 ? maxDecodeLongEdge : undefined);
        const decodeMs = Math.round(performance.now() - t0);
        let img = image;
        if (maxDecodeLongEdge > 0) {
          const longEdge = Math.max(img.width, img.height);
          if (longEdge > maxDecodeLongEdge) {
            img = downscaleRaw(img, maxDecodeLongEdge / longEdge);
          }
        }
        const data = img.data;
        reply(req.id, { width: img.width, height: img.height, data, backend, decodeMs }, [data.buffer as ArrayBuffer]);
      } catch (err) {
        fail(req.id, String(err));
      }
      return;
    }
    case 'decodeAndPng': {
      try {
        const fmt = handlerForEntry(req.codec, req.fileName ?? '');
        const { image } = await fmt.decode(req.buffer);
        const png = await encodePng(image);
        const buffer = png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer;
        reply(req.id, { buffer }, [buffer]);
      } catch (err) {
        fail(req.id, String(err));
      }
      return;
    }
    case 'probeEncoder64': {
      // can this browser run the shipped 64-bit (memory64) JXL encoder?
      try {
        reply(req.id, { available: await probeEncoder64() });
      } catch (err) {
        fail(req.id, String(err));
      }
      return;
    }
    case 'setEncoder64Allowed': {
      setEncoder64Allowed(req.allowed);
      reply(req.id, {});
      return;
    }
    case 'setMaxDecodeRes': {
      maxDecodeLongEdge = Math.max(0, Math.round(req.value));
      reply(req.id, { value: maxDecodeLongEdge });
      return;
    }
    case 'calibrate': {
      // measure this machine's lossless effort-7 throughput once per export,
      // so encodeSource can pick an effort that stays within the time budget
      try {
        const img = synthPhoto(768, 768, 1234);
        const t0 = performance.now();
        await encodeJxl(img, { lossless: true, quality: 100, effort: 7 });
        const sec = (performance.now() - t0) / 1000;
        mpPerSecAtEffort7 = (768 * 768 / 1e6) / Math.max(sec, 0.001);
        releaseEncoderMemory();
        reply(req.id, { mpPerSecAtEffort7, seconds: sec });
      } catch (err) {
        fail(req.id, String(err));
      }
      return;
    }
    case 'encodeSource': {
      try {
        // decode at FULL resolution — the encode pixel budget is applied at
        // encode time (encodeWithFallback), not by downscaling the decode
        const { image: rawImg, sourceWidth, sourceHeight } = await decodeSource(req.fileName, req.raw);
        // the slider effort is used as-is (the only automatic adjustment is the
        // pixel-budget downscale for the 32-bit encoder, applied in encodeWithFallback)
        const opts = req.options;
        const { buffer, downscaledTo: shrunk, lossy } = await encodeWithFallback(rawImg, opts);
        const downscaledTo = shrunk ?? (sourceWidth !== rawImg.width || sourceHeight !== rawImg.height
          ? { width: rawImg.width, height: rawImg.height }
          : undefined);
        // the effort actually used
        const effort = buildEncodeAttempts(rawImg, opts)[0].effort;
        reply(req.id, { buffer, downscaledTo, effort, lossy, encoder64: has64BitEncoder() }, [buffer]);
      } catch (err) {
        fail(req.id, String(err));
      }
      return;
    }
    case 'encodeThumbnail': {
      // low-res (720p long edge) lossless JXL used as the package thumbnail
      try {
        const { image: small } = await decodeSource(req.fileName, req.raw, 1280);
        const buffer = await encodeJxl(small, { lossless: true, quality: 100, effort: 3 });
        reply(req.id, { buffer }, [buffer]);
      } catch (err) {
        fail(req.id, String(err));
      }
      return;
    }
    case 'decryptThumbnail': {
      try {
        const state = store.get(req.packageId);
        if (!state || state.kind !== 'pkg') throw new Error('unknown package');
        if (!state.key) throw new Error('package is locked');
        const buffer = decryptThumbnail(state.parsed, state.key);
        reply(req.id, { buffer: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) }, [buffer.buffer]);
      } catch (err) {
        if (err instanceof AuthenticationError) fail(req.id, 'Authentication failed', 'auth');
        else fail(req.id, String(err));
      }
      return;
    }
    case 'saveCurrentThumb': {
      // "Current image as Thumbnail" savegame: encode the currently shown entry
      // as a tiny JXL (320px long edge, fast effort) and encrypt it with the set's
      // OWN key — so it unlocks with the same password and is deleted together
      // with the set's session record. Returns nonce‖cipher as raw buffers.
      try {
        const state = store.get(req.packageId);
        if (!state || state.kind !== 'pkg') throw new Error('unknown package');
        if (!state.key || !state.index) throw new Error('package is locked');
        const entry = state.index[req.entryIndex];
        if (!entry) throw new Error('entry index out of range');
        const plain = decryptEntry(state.parsed, req.entryIndex, state.key);
        const fmt = formatForCodec(entry.codec as EntryCodec);
        const { image: decoded } = await fmt.decode(plain.slice().buffer as ArrayBuffer);
        const scale = Math.min(1, 320 / Math.max(decoded.width, decoded.height));
        const small = downscaleRaw(decoded, scale);
        const jxl = new Uint8Array(await encodeJxl(small, { lossless: true, quality: 100, effort: 1 }));
        const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
        const cipher = xchacha20poly1305(state.key, nonce, state.parsed.aad ?? undefined).encrypt(jxl);
        const nonceBuf = nonce.buffer.slice(nonce.byteOffset, nonce.byteOffset + nonce.byteLength) as ArrayBuffer;
        const cipherBuf = cipher.buffer.slice(cipher.byteOffset, cipher.byteOffset + cipher.byteLength) as ArrayBuffer;
        reply(req.id, { nonce: nonceBuf, cipher: cipherBuf }, [nonceBuf, cipherBuf]);
      } catch (err) {
        fail(req.id, String(err));
      }
      return;
    }
    case 'loadCurrentThumb': {
      // Decrypt a persisted current-image thumbnail with the set's key and
      // decode it for the list thumbnail.
      try {
        const state = store.get(req.packageId);
        if (!state || state.kind !== 'pkg') throw new Error('unknown package');
        if (!state.key) throw new Error('package is locked');
        const plain = xchacha20poly1305(state.key, new Uint8Array(req.nonce), state.parsed.aad ?? undefined).decrypt(new Uint8Array(req.cipher));
        const img = await decodeJxl(plain.slice().buffer as ArrayBuffer);
        // reply with the typed array itself (like decodeJxl does) — a raw
        // ArrayBuffer would arrive unwrapped and draw black
        const data = img.data;
        reply(req.id, { width: img.width, height: img.height, data }, [data.buffer as ArrayBuffer]);
      } catch (err) {
        if (err instanceof AuthenticationError) fail(req.id, 'Authentication failed', 'auth');
        else fail(req.id, String(err));
      }
      return;
    }
    case 'buildPackage': {
      try {
        const buf = await buildPackage(req.images, req.password, req.thumbnail ? new Uint8Array(req.thumbnail) : undefined);
        reply(req.id, { buffer: buf }, [buf]);
      } catch (err) {
        fail(req.id, String(err));
      }
      return;
    }
    case 'fingerprint': {
      // sha256 of the raw file bytes, for import dedupe (runs in the worker
      // because the strict CSP blocks main-thread WebAssembly compilation)
      reply(req.id, { hex: await sha256(new Uint8Array(req.raw)) });
      return;
    }
    case 'removePackage': {
      // wipe the key and drop all package bytes from memory
      const st = store.get(req.packageId);
      if (st && st.kind === 'pkg' && st.key) zeroize(st.key);
      store.delete(req.packageId);
      reply(req.id, {});
      return;
    }
    case 'setNativeJxl': {
      // Settings window toggle: native browser JXL decode on/off in this worker
      setNativeJxlEnabled(req.enabled);
      reply(req.id, {});
      return;
    }
    case 'resetEncoder': {
      // Release encoder memory between encodes: the 32-bit module (2 GB cap)
      // is dropped so repeated encodes keep headroom; a healthy 64-bit module
      // is kept — re-instantiating it right after a large encode can OOM while
      // the old multi-GB heap is not yet garbage-collected.
      releaseEncoderMemory();
      reply(req.id, {});
      return;
    }
    case 'clear': {
      releaseEncoderMemory();
      for (const state of store.values()) {
        if (state.kind === 'pkg' && state.key) zeroize(state.key);
      }
      store.clear();
      reply(req.id, {});
      return;
    }
  }
}

scope.onmessage = (e: MessageEvent<Request>) => {
  void handle(e.data);
};
