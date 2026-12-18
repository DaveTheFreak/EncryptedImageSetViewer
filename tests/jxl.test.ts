import { describe, it, expect } from 'vitest';
import { encodeJxl, decodeJxl, buildEncodeAttempts, pickEffortForTimeBudget, resetEncoderModule, encodeScaleForPixels, MAX_ENCODE_PIXELS, wasmMemory64Supported, maxEncodePixels, probeEncoder64, setEncoder64Allowed, isEncoder64Allowed, type RawImage } from '../src/core/jxl.js';
import { buildPackage, parsePackage, openPackageIndex, decryptEntry } from '../src/core/package.js';

function testPattern(size = 64): RawImage {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      data[i] = (x * 255) % 256; // R
      data[i + 1] = (y * 255) % 256; // G
      data[i + 2] = ((x + y) * 128) % 256; // B
      data[i + 3] = 255; // A
    }
  }
  return { width: size, height: size, data };
}

describe('jxl codec wrapper', () => {
  it('encodes a test pattern to JXL and decodes it back losslessly', async () => {
    const original = testPattern(64);
    const jxl = await encodeJxl(original, { lossless: true, quality: 100, effort: 7 });
    expect(jxl.byteLength).toBeGreaterThan(0);

    const decoded = await decodeJxl(jxl);
    expect(decoded.width).toBe(original.width);
    expect(decoded.height).toBe(original.height);
    expect(Array.from(decoded.data)).toEqual(Array.from(original.data));
  }, 30000);

  it('decodes a JXL buffer held purely in memory', async () => {
    const original = testPattern(32);
    const jxl = await encodeJxl(original, { lossless: true, quality: 100, effort: 3 });
    // copy into a fresh buffer to prove decode works from an arbitrary ArrayBuffer
    const copy = jxl.slice(0);
    const decoded = await decodeJxl(copy);
    expect(decoded.width).toBe(32);
    expect(Array.from(decoded.data.slice(0, 16))).toEqual(Array.from(original.data.slice(0, 16)));
  }, 30000);

  it('lossy encoding produces a valid decodable JXL', async () => {
    const original = testPattern(48);
    const jxl = await encodeJxl(original, { lossless: false, quality: 80, effort: 5 });
    const decoded = await decodeJxl(jxl);
    expect(decoded.width).toBe(48);
    expect(decoded.height).toBe(48);
    expect(decoded.data.length).toBe(48 * 48 * 4);
  }, 30000);

  it('rejects garbage input', async () => {
    await expect(decodeJxl(new Uint8Array([1, 2, 3, 4, 5]).buffer)).rejects.toThrow();
  }, 30000);

  it('lossless ignores the passed quality value entirely (forced to 100)', async () => {
    const original = testPattern(48);
    const a = await encodeJxl(original, { lossless: true, quality: 1, effort: 5 });
    const b = await encodeJxl(original, { lossless: true, quality: 100, effort: 5 });
    // identical bytes -> the quality value had zero effect in lossless mode
    expect(Array.from(new Uint8Array(a))).toEqual(Array.from(new Uint8Array(b)));
    const dec = await decodeJxl(a);
    expect(Array.from(dec.data)).toEqual(Array.from(original.data));
  }, 60000);

  it('builds a fallback ladder: small images keep requested effort, huge images cap it', () => {
    const small = buildEncodeAttempts({ width: 100, height: 100, data: new Uint8ClampedArray(40000) }, { lossless: true, quality: 100, effort: 7 });
    expect(small[0]).toEqual({ lossless: true, quality: 100, effort: 7 });
    expect(small.some((a) => a.lossless)).toBe(true);
    expect(small[small.length - 1].lossless).toBe(false); // lossy last resort

    const huge = buildEncodeAttempts({ width: 5120, height: 2880, data: new Uint8ClampedArray(4) }, { lossless: true, quality: 100, effort: 9 });
    expect(huge[0].effort).toBeLessThanOrEqual(3); // memory cap for >12MP
    expect(huge.every((a, i) => i === 0 || a.effort < huge[i - 1].effort || !a.lossless)).toBe(true);

    const smallImg = buildEncodeAttempts({ width: 800, height: 600, data: new Uint8ClampedArray(4) }, { lossless: true, quality: 100, effort: 9 });
    expect(smallImg[0].effort).toBe(9); // no memory cap below 12MP

    // time-budget picking: fast machine, 7.8MP at 0.62 MP/s (effort 7 ref):
    // e9 predicts 7.8/0.62*25 = 314s > 5s, e5 predicts 2.5s -> picks 5
    const picked = pickEffortForTimeBudget(3840 * 2024, 0.62, 5, 9);
    expect(picked).toBe(5);
    // huge image: memory cap wins even on a fast machine
    expect(pickEffortForTimeBudget(5120 * 2880, 100, 5, 9)).toBe(3);
    // tiny image on a slow machine still gets a sane low effort within budget
    expect(pickEffortForTimeBudget(800 * 600, 0.05, 5, 9)).toBeLessThanOrEqual(9);
    expect(pickEffortForTimeBudget(800 * 600, 0.05, 5, 9)).toBeGreaterThanOrEqual(1);

    const lossy = buildEncodeAttempts({ width: 100, height: 100, data: new Uint8ClampedArray(40000) }, { lossless: false, quality: 80, effort: 9 });
    expect(lossy[0]).toEqual({ lossless: false, quality: 80, effort: 9 });
    expect(lossy.every((a) => !a.lossless)).toBe(true);
  });

  it('memory64 probe + 64-bit encoder fallback (no /jxl64 module in tests)', async () => {
    expect(typeof wasmMemory64Supported()).toBe('boolean');
    // without the shipped 64-bit module the encode budget stays at the 32-bit cap
    expect(await maxEncodePixels()).toBe(MAX_ENCODE_PIXELS);
    expect(await probeEncoder64()).toBe(false);
  });

  it('setEncoder64Allowed(false) force-disables the 64-bit encoder path', async () => {
    setEncoder64Allowed(false);
    expect(isEncoder64Allowed()).toBe(false);
    expect(await probeEncoder64()).toBe(false); // even if the browser supports memory64
    expect(await maxEncodePixels()).toBe(MAX_ENCODE_PIXELS); // 32-bit cap applies
    setEncoder64Allowed(true);
    expect(isEncoder64Allowed()).toBe(true);
  });

  it('encodeScaleForPixels: small images untouched, huge images capped at MAX_ENCODE_PIXELS', () => {
    expect(encodeScaleForPixels(4000, 3000)).toBe(1); // 12 MP < budget
    const s = encodeScaleForPixels(8256, 5504); // 44 MP camera file
    expect(s).toBeLessThan(1);
    expect(Math.floor(8256 * s) * Math.floor(5504 * s)).toBeLessThanOrEqual(MAX_ENCODE_PIXELS);
  });

  it('repeated encodes keep working after resetEncoderModule (worker memory hygiene)', async () => {
    // Regression: WASM memory never shrinks, so a worker that encodes many
    // images sequentially must be able to drop the encoder module between
    // encodes or later images abort on the 2 GB cap.
    for (let round = 0; round < 3; round++) {
      const original = testPattern(96);
      const jxl = await encodeJxl(original, { lossless: true, quality: 100, effort: 3 });
      const decoded = await decodeJxl(jxl);
      expect(decoded.width).toBe(96);
      expect(Array.from(decoded.data)).toEqual(Array.from(original.data));
      resetEncoderModule();
    }
  }, 60000);

  it('full pipeline: JXL images inside an encrypted package survive the roundtrip', async () => {
    const img = testPattern(32);
    const jxl = await encodeJxl(img, { lossless: true, quality: 100, effort: 7 });
    const password = new TextEncoder().encode('pkg-test');
    const pkgBuf = await buildPackage([{ name: 'pat', fileName: 'pat.jxl', codec: 'jxl', data: new Uint8Array(jxl) }], password);
    const pkg = parsePackage(pkgBuf);
    const { key } = await openPackageIndex(pkg, password);
    const plain = decryptEntry(pkg, 0, key);
    const decoded = await decodeJxl(plain.slice().buffer as ArrayBuffer);
    expect(decoded.width).toBe(32);
    expect(Array.from(decoded.data)).toEqual(Array.from(img.data));
  }, 60000);
});
