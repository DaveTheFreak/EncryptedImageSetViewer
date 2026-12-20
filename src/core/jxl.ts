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
 * 64-bit WASM (memory64): engines that ship it can run modules compiled with
 * -sMEMORY64, whose linear memory is NOT capped at 4 GB. We ship such a JXL
 * encoder as /jxl64/jxl_enc64.js + .wasm (public dir). When the browser lacks
 * memory64 — or the files are missing — we fall back to the bundled 32-bit
 * encoder and its 2 GB / MAX_ENCODE_PIXELS cap.
 */
export function wasmMemory64Supported(): boolean {
  try {
    // the 'i64' memory index only exists when the engine has memory64 enabled
    const mem = new WebAssembly.Memory({ initial: 1, maximum: 2, index: 'i64' } as unknown as WebAssembly.MemoryDescriptor);
    return mem.buffer.byteLength === 65536;
  } catch {
    return false;
  }
}

const ENC64_JS = '/jxl64/jxl_enc64.js';
const ENC64_WASM = '/jxl64/jxl_enc64.wasm';

let enc64Promise: Promise<JxlEncModule | null> | null = null;
let enc64Available = false;
let enc64Allowed = true;

/**
 * Allow or block the 64-bit (memory64) encoder regardless of browser support —
 * Settings toggle, so both encoder paths can be exercised. Resets any probed
 * module state; call probeEncoder64() afterwards to set has64BitEncoder().
 */
export function setEncoder64Allowed(allowed: boolean): void {
  enc64Allowed = allowed;
  enc64Promise = null;
  enc64Available = false;
}

async function getEnc64Module(): Promise<JxlEncModule | null> {
  if (!enc64Promise) {
    enc64Promise = (async (): Promise<JxlEncModule | null> => {
      if (!enc64Allowed || !wasmMemory64Supported()) return null;
      try {
        const origin = (globalThis as { location?: Location }).location?.origin;
        const jsUrl = origin ? new URL(ENC64_JS, origin).href : ENC64_JS;
        const wasmUrl = origin ? new URL(ENC64_WASM, origin).href : ENC64_WASM;
        // non-literal specifier + @vite-ignore: stays a runtime import, so the
        // build does not fail when the 64-bit files are not shipped yet
        const factory = (await import(/* @vite-ignore */ jsUrl)).default;
        const res = await fetch(wasmUrl);
        if (!res.ok) return null;
        const wasmBinary = await res.arrayBuffer();
        // memory64 module: instantiate from a compiled module (the generated
        // glue does not read moduleArg.wasmBinary)
        const wasmModule = await WebAssembly.compile(wasmBinary);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const instantiateWasm = (imports: WebAssembly.Imports, cb: (i: WebAssembly.Instance) => void) => {
          const inst = new WebAssembly.Instance(wasmModule, imports);
          cb(inst);
          return inst.exports;
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (await initEmscriptenModule(factory as any, undefined, { noInitialRun: true, instantiateWasm } as any)) as JxlEncModule;
      } catch {
        return null;
      }
    })();
  }
  return enc64Promise;
}

/** Probe once (call at startup): is the 64-bit encoder usable in this browser? */
export async function probeEncoder64(): Promise<boolean> {
  enc64Available = (await getEnc64Module()) !== null;
  return enc64Available;
}

/** Whether the 64-bit encoder is currently allowed (Settings toggle, not probe). */
export function isEncoder64Allowed(): boolean {
  return enc64Allowed;
}

/** Sync flag for UI/estimates after probeEncoder64() ran. */
export function has64BitEncoder(): boolean {
  return enc64Available;
}

/** Pixel budget for one encode: uncapped with the 64-bit encoder, else 20 MP. */
export async function maxEncodePixels(): Promise<number> {
  return (await getEnc64Module()) !== null ? Number.MAX_SAFE_INTEGER : MAX_ENCODE_PIXELS;
}

/**
 * After an emscripten abort() the runtime is dead, so the next attempt must
 * use a freshly instantiated module. Also used to release the (never
 * shrinking) WASM memory after an encode so repeated encodes in the same
 * worker do not accumulate towards the 2 GB cap.
 */
export function resetEncoderModule(): void {
  encModulePromise = null;
  enc64Promise = null;
}

/**
 * Release encoder memory between encodes WITHOUT dropping a healthy 64-bit
 * module: the 32-bit module (fixed 2 GB cap) is always dropped so repeated
 * encodes keep headroom, but the 64-bit (memory64) instance is kept when
 * active. Re-instantiating it right after a large encode can fail with
 * "Cannot allocate Wasm memory for new instance" while the previous multi-GB
 * heap is not yet garbage-collected — one reused heap (max 16 GiB) is strictly
 * better than stacking several. A dead (aborted) 64-bit runtime is already
 * dropped by the resetEncoderModule() call in encodeJxl's catch path.
 */
export function releaseEncoderMemory(): void {
  encModulePromise = null;
  if (!has64BitEncoder()) enc64Promise = null;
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
  // memory-safety cap only for the 32-bit (2 GB) encoder; the 64-bit memory64
  // encoder has no such limit, so there the slider effort is used as-is
  return !has64BitEncoder() && pixels > 12_000_000 ? Math.min(requested, 3) : requested;
}

/**
 * Pixel-count budget for ONE JXL encode. The single-threaded WASM encoder has
 * a 2 GB linear-memory cap; measured on this build: 20 MP lossless encodes
 * fine even at effort 3, 22 MP aborts ("memory access out of bounds") at ANY
 * effort, lossless or lossy, progressive or not — so ~45 MP (a 44 MP camera
 * file) can never be encoded as a single JXL frame with this codec build.
 * Encode paths must downscale to this budget (aspect preserved) before
 * calling the encoder.
 */
export const MAX_ENCODE_PIXELS = 20_000_000;

/** Aspect-preserving scale that brings w*h at or below the given pixel budget. */
export function encodeScaleForPixels(width: number, height: number, budget: number = MAX_ENCODE_PIXELS): number {
  return Math.min(1, Math.sqrt(budget / (width * height)));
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
      // prefer the 64-bit (memory64) encoder when the browser supports it and
      // the module is shipped; otherwise the bundled 32-bit 2 GB encoder
      const module = (await getEnc64Module()) ?? (await getEncModule());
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
      // Any throw from module.encode (abort, "memory access out of bounds",
      // "unreachable") can leave the WASM runtime dead — always reset, so the
      // next attempt gets a fresh module instead of stacking dead 2 GB heaps.
      resetEncoderModule();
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
