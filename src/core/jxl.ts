/**
 * JPEG XL codec wrapper around @jsquash/jxl (WASM libjxl), always operating
 * on in-memory buffers. Uses the single-threaded codec builds loaded from
 * inline WASM data URLs so behavior is identical in every browser and in
 * Node (tests), with no reliance on browser-native JXL decoding.
 */
import encFactory from '@jsquash/jxl/codec/enc/jxl_enc.js';
import decFactory from '@jsquash/jxl/codec/dec/jxl_dec.js';
import { defaultOptions } from '@jsquash/jxl/meta.js';
import { initEmscriptenModule } from '@jsquash/jxl/utils.js';
import encWasmUrl from '@jsquash/jxl/codec/enc/jxl_enc.wasm?inline';
import decWasmUrl from '@jsquash/jxl/codec/dec/jxl_dec.wasm?inline';

/** DOM-free image representation: RGBA8 pixels. */
export interface RawImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface JxlEncodeOptions {
  lossless: boolean;
  /** 1-100; libjxl maps this to distance. Ignored when lossless. */
  quality: number;
  /** 1-9, default 7. */
  effort: number;
}

interface JxlEncModule {
  encode(data: BufferSource, width: number, height: number, options: unknown): Uint8Array | null;
}

interface JxlDecModule {
  decode(buffer: ArrayBuffer): { width: number; height: number; data: Uint8ClampedArray } | null;
}

async function instantiate(factory: unknown, wasmUrl: string): Promise<unknown> {
  const res = await fetch(wasmUrl);
  const wasmBinary = await res.arrayBuffer();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return initEmscriptenModule(factory as any, undefined, { wasmBinary });
}

let encModulePromise: Promise<JxlEncModule> | null = null;
let decModulePromise: Promise<JxlDecModule> | null = null;

function getEncModule(): Promise<JxlEncModule> {
  if (!encModulePromise) {
    encModulePromise = instantiate(encFactory, encWasmUrl) as Promise<JxlEncModule>;
  }
  return encModulePromise;
}

/**
 * After an emscripten abort() the runtime is dead, so the next attempt must
 * use a freshly instantiated module. Also used to release the (never
 * shrinking) WASM memory after an encode so repeated encodes in the same
 * worker do not accumulate towards the 2 GB cap.
 */
export function resetEncoderModule(): void {
  encModulePromise = null;
}

function isAbortError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('Aborted') || msg.includes('abort(');
}

function getDecModule(): Promise<JxlDecModule> {
  if (!decModulePromise) {
    decModulePromise = instantiate(decFactory, decWasmUrl) as Promise<JxlDecModule>;
  }
  return decModulePromise;
}

function fullEncodeOptions(options: JxlEncodeOptions): Record<string, unknown> {
  return {
    ...defaultOptions,
    lossless: options.lossless,
    quality: options.lossless ? 100 : Math.max(1, Math.min(100, Math.round(options.quality))),
    effort: Math.max(1, Math.min(9, Math.round(options.effort))),
  };
}

/**
 * Effective lossless effort for a given pixel count: effort 9 on multi-MP
 * photos takes many minutes for a marginal size gain and risks the encoder's
 * 2 GB memory cap, so large images are always capped to a moderate effort.
 */
export function capEffortForPixels(pixels: number, requested: number): number {
  return pixels > 12_000_000 ? Math.min(requested, 3) : requested;
}

/**
 * Relative encode-time cost per effort level (measured on photo-like
 * content: effort 7 is the reference at 1.0; effort 9 is ~25x slower).
 */
export const EFFORT_TIME_FACTOR: Record<number, number> = { 1: 0.02, 2: 0.03, 3: 0.08, 4: 0.12, 5: 0.2, 6: 0.5, 7: 1, 8: 6, 9: 25 };

/** Default per-image encode time budget in seconds. */
export const ENCODE_TIME_BUDGET_SEC = 5;

/**
 * Pick the highest effort whose predicted encode time stays within the
 * budget, given this machine's measured throughput at effort 7
 * (megapixels per second). Combines a speed budget with the memory-safety
 * cap for very large images.
 */
export function pickEffortForTimeBudget(pixels: number, mpPerSecAtEffort7: number, budgetSec = ENCODE_TIME_BUDGET_SEC, maxEffort = 9): number {
  const memCap = capEffortForPixels(pixels, maxEffort);
  if (mpPerSecAtEffort7 <= 0) return Math.min(3, memCap);
  let best = 1;
  for (let e = 1; e <= memCap; e++) {
    const predicted = (pixels / 1e6 / mpPerSecAtEffort7) * (EFFORT_TIME_FACTOR[e] ?? 1);
    if (predicted <= budgetSec) best = e;
  }
  return best;
}

/**
 * Build the fallback ladder for large images. The WASM encoder has a 2 GB
 * memory cap; high effort on large photos can exceed it and abort. Start
 * with a lower effort for very large images, then retry cheaper settings.
 */
export function buildEncodeAttempts(image: RawImage, options: JxlEncodeOptions): JxlEncodeOptions[] {
  const pixels = image.width * image.height;
  const attempts: JxlEncodeOptions[] = [];
  const push = (o: JxlEncodeOptions) => {
    if (!attempts.some((a) => a.lossless === o.lossless && a.quality === o.quality && a.effort === o.effort)) {
      attempts.push(o);
    }
  };
  if (options.lossless) {
    // memory-safety cap only; the time-budget effort is chosen by the caller
    const initialEffort = capEffortForPixels(pixels, options.effort);
    push({ lossless: true, quality: 100, effort: initialEffort });
    for (const e of [5, 3, 1]) {
      if (e < initialEffort) push({ lossless: true, quality: 100, effort: e });
    }
    // last resort for huge lossless images: lossy
    push({ lossless: false, quality: Math.max(1, Math.min(100, Math.round(options.quality))), effort: 3 });
  } else {
    push({ lossless: false, quality: options.quality, effort: options.effort });
    for (const e of [5, 3, 1]) {
      if (e < options.effort) push({ lossless: false, quality: options.quality, effort: e });
    }
  }
  return attempts;
}

/** Encode RGBA pixels to a JPEG XL file held entirely in memory. */
export async function encodeJxl(image: RawImage, options: JxlEncodeOptions): Promise<ArrayBuffer> {
  let lastErr: unknown = null;
  for (const attempt of buildEncodeAttempts(image, options)) {
    try {
      const module = await getEncModule();
      const fullOptions = fullEncodeOptions(attempt);
      let result: Uint8Array | null = null;
      try {
        result = module.encode(image.data as unknown as BufferSource, image.width, image.height, fullOptions);
      } catch (err) {
        throw new Error(`JXL encoding threw: ${String(err)} (w=${image.width} h=${image.height} bytes=${image.data.length} opts=${JSON.stringify(fullOptions)})`);
      }
      if (!result) throw new Error(`JXL encoding failed: encoder returned null (w=${image.width} h=${image.height} bytes=${image.data.length} opts=${JSON.stringify(fullOptions)})`);
      return result.buffer.slice(result.byteOffset, result.byteOffset + result.byteLength) as ArrayBuffer;
    } catch (err) {
      lastErr = err;
      if (isAbortError(err)) resetEncoderModule();
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Tiny valid 1x1 lossless JXL (29 bytes), used to probe once whether the
 * current environment can natively decode JXL blobs at all.
 */
const PROBE_JXL = new Uint8Array([255, 10, 0, 16, 176, 18, 8, 8, 16, 0, 68, 0, 75, 18, 165, 66, 133, 36, 214, 104, 235, 3, 71, 7, 64, 16, 75, 246, 1]);

/** null = not probed yet, true = native JXL decode available, false = WASM only. */
let nativeJxlSupport: boolean | null = null;

/**
 * Master switch for the native browser decoder (Settings window). When false,
 * decodeJxl always uses the WASM build — lets users (and tests) force the
 * WASM path even on browsers that support JXL natively.
 */
let nativeJxlEnabled = true;

export function setNativeJxlEnabled(enabled: boolean): void {
  nativeJxlEnabled = enabled;
}

export function isNativeJxlEnabled(): boolean {
  return nativeJxlEnabled;
}

/**
 * Native browser decode path: createImageBitmap() on a JXL blob runs in the
 * browser's own multi-threaded image pipeline (Chrome/Firefox/Safari decode
 * JXL natively), which is several times faster than the single-threaded WASM
 * libjxl build. colorSpaceConversion/premultiplyAlpha 'none' keeps 8-bit
 * lossless pixels bit-exact. Returns null when unavailable or when this
 * particular file fails natively (caller then uses WASM).
 */
async function nativeDecodeJxl(buffer: ArrayBuffer): Promise<RawImage | null> {
  if (!nativeJxlEnabled) return null;
  if (!(await probeNativeSupport())) return null;
  try {
    const bmp = await createImageBitmap(new Blob([buffer], { type: 'image/jxl' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const w = bmp.width;
    const h = bmp.height;
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return null;
    }
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    const img = ctx.getImageData(0, 0, w, h);
    return { width: w, height: h, data: img.data };
  } catch {
    return null; // this file failed natively — fall back to WASM for it
  }
}

/**
 * One-time probe of whether this environment can natively decode JXL at all.
 * Ignores the user's enable/disable toggle — this reports AVAILABILITY (used
 * to grey out the Settings checkbox), not the current setting.
 */
async function probeNativeSupport(): Promise<boolean> {
  if (nativeJxlSupport !== null) return nativeJxlSupport;
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') {
    nativeJxlSupport = false;
    return false;
  }
  try {
    const bmp = await createImageBitmap(new Blob([PROBE_JXL], { type: 'image/jxl' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    nativeJxlSupport = bmp.width === 1 && bmp.height === 1;
    bmp.close();
  } catch {
    nativeJxlSupport = false;
  }
  return nativeJxlSupport;
}

/** Report whether the browser's native JXL decoder is available (ignores the user toggle). */
export async function probeNativeJxlDecode(): Promise<boolean> {
  return probeNativeSupport();
}

export type DecodeBackend = 'native' | 'wasm';

/** Like decodeJxl, but also reports which backend produced the pixels (for perf logging). */
export async function decodeJxlWithBackend(buffer: ArrayBuffer): Promise<{ image: RawImage; backend: DecodeBackend }> {
  const native = await nativeDecodeJxl(buffer);
  if (native) return { image: native, backend: 'native' };
  const module = await getDecModule();
  const result = module.decode(buffer);
  if (!result) throw new Error('JXL decoding failed');
  return { image: { width: result.width, height: result.height, data: result.data }, backend: 'wasm' };
}

/**
 * Decode a JPEG XL file from memory into RGBA pixels. Prefers the browser's
 * native (multi-threaded) JXL decoder when available, falls back to the
 * WASM libjxl build otherwise. The buffer is only read, never modified —
 * callers may transfer ownership (e.g. into a worker) and pass it directly,
 * avoiding an extra full-size copy.
 */
export async function decodeJxl(buffer: ArrayBuffer): Promise<RawImage> {
  return (await decodeJxlWithBackend(buffer)).image;
}
