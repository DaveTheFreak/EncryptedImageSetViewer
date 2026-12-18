/**
 * AVIF decode wrapper around @jsquash/avif (WASM libavif), mirroring the JXL
 * wrapper: browser-accelerated decode first (createImageBitmap on an AVIF
 * blob runs in the browser's own multi-threaded image pipeline where AVIF
 * is supported natively), falling back to the single-threaded WASM libavif
 * build otherwise. The WASM is inlined as a data URL so behavior is identical
 * in every browser and in Node (tests).
 */
import decFactory from '@jsquash/avif/codec/dec/avif_dec.js';

import { initEmscriptenModule } from '@jsquash/avif/utils.js';

import decWasmUrl from '@jsquash/avif/codec/dec/avif_dec.wasm?inline';

import type { RawImage } from './jxl.js';

interface AvifDecModule {
  decode(buffer: ArrayBuffer, bitDepth: 8): { width: number; height: number; data: Uint8ClampedArray } | null;
}

async function instantiate(factory: unknown, wasmUrl: string): Promise<unknown> {
  const res = await fetch(wasmUrl);
  const wasmBinary = await res.arrayBuffer();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return initEmscriptenModule(factory as any, undefined, { wasmBinary });
}

let decModulePromise: Promise<AvifDecModule> | null = null;

function getDecModule(): Promise<AvifDecModule> {
  if (!decModulePromise) {
    decModulePromise = instantiate(decFactory, decWasmUrl) as Promise<AvifDecModule>;
  }
  return decModulePromise;
}

/**
 * Tiny valid 1x1 AVIF (310 bytes, generated with @jsquash/avif's encoder),
 * used to probe once whether the current environment can natively decode AVIF.
 */
const PROBE_AVIF = new Uint8Array([0,0,0,32,102,116,121,112,97,118,105,102,0,0,0,0,97,118,105,102,109,105,102,49,109,105,97,102,77,65,49,66,0,0,0,242,109,101,116,97,0,0,0,0,0,0,0,40,104,100,108,114,0,0,0,0,0,0,0,0,112,105,99,116,0,0,0,0,0,0,0,0,0,0,0,0,108,105,98,97,118,105,102,0,0,0,0,14,112,105,116,109,0,0,0,0,0,1,0,0,0,30,105,108,111,99,0,0,0,0,68,0,0,1,0,1,0,0,0,1,0,0,1,26,0,0,0,28,0,0,0,40,105,105,110,102,0,0,0,0,0,1,0,0,0,26,105,110,102,101,2,0,0,0,0,1,0,0,97,118,49,67,111,108,111,114,0,0,0,0,106,105,112,114,112,0,0,0,75,105,112,99,111,0,0,0,20,105,115,112,101,0,0,0,0,0,0,0,1,0,0,0,1,0,0,0,16,112,105,120,105,0,0,0,0,3,8,8,8,0,0,0,12,97,118,49,67,129,0,12,0,0,0,0,19,99,111,108,114,110,99,108,120,0,2,0,2,0,6,128,0,0,0,23,105,112,109,97,0,0,0,0,0,0,0,1,0,1,4,1,2,131,4,0,0,0,36,109,100,97,116,18,0,10,8,24,0,6,8,16,16,52,32,50,14,24,0,10,40,162,132,0,0,158,5,154,139,184,64]);

/** null = not probed yet, true = native AVIF decode available, false = WASM only. */
let nativeAvifSupport: boolean | null = null;

async function probeNativeSupport(): Promise<boolean> {
  if (nativeAvifSupport !== null) return nativeAvifSupport;
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') {
    nativeAvifSupport = false;
    return false;
  }
  try {
    const bmp = await createImageBitmap(new Blob([PROBE_AVIF], { type: 'image/avif' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    nativeAvifSupport = bmp.width === 1 && bmp.height === 1;
    bmp.close();
  } catch {
    nativeAvifSupport = false;
  }
  return nativeAvifSupport;
}

/** Report whether the browser's native AVIF decoder is available. */
export async function probeNativeAvifDecode(): Promise<boolean> {
  return probeNativeSupport();
}

/** Native browser decode path; null when unavailable or when this file fails natively. */
async function nativeDecodeAvif(buffer: ArrayBuffer): Promise<RawImage | null> {
  if (!(await probeNativeSupport())) return null;
  try {
    const bmp = await createImageBitmap(new Blob([buffer], { type: 'image/avif' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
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

export type AvifBackend = 'native' | 'wasm';

/** Decode AVIF, browser-native first, WASM fallback; reports which backend produced the pixels. */
export async function decodeAvifWithBackend(buffer: ArrayBuffer): Promise<{ image: RawImage; backend: AvifBackend }> {
  const native = await nativeDecodeAvif(buffer);
  if (native) return { image: native, backend: 'native' };
  const module = await getDecModule();
  const result = module.decode(buffer, 8);
  if (!result) throw new Error('AVIF decoding failed');
  return { image: { width: result.width, height: result.height, data: result.data }, backend: 'wasm' };
}

/** Decode an AVIF file from memory into RGBA pixels. */
export async function decodeAvif(buffer: ArrayBuffer): Promise<RawImage> {
  return (await decodeAvifWithBackend(buffer)).image;
}

/** True for AVIF file names (extension-based, like the rest of the app). */
export function isAvifFileName(name: string): boolean {
  return /\.avif$/i.test(name);
}
