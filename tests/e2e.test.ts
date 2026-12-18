/**
 * End-to-end test of the full user journey through the same code paths the
 * app uses: encode images to JXL -> build .jxlp -> import (parse) -> wrong
 * password -> correct password across two packages -> decrypt + decode every
 * image -> verify pixels. Mirrors: Encrypt view export, Files > Import,
 * try-then-prompt password flow, viewer getImage.
 */
import { describe, it, expect } from 'vitest';
import { encodeJxl, decodeJxl, type RawImage } from '../src/core/jxl.js';
import {
  buildPackage,
  parsePackage,
  openPackageIndex,
  decryptEntry,
  type ParsedPackage,
} from '../src/core/package.js';
import { AuthenticationError, MalformedPackageError } from '../src/core/errors.js';

function pattern(size: number, seed: number): RawImage {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      data[i] = (x * 3 + seed) % 256;
      data[i + 1] = (y * 5 + seed * 2) % 256;
      data[i + 2] = ((x + y) * 2 + seed) % 256;
      data[i + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

async function openWithPassword(pkg: ParsedPackage, password: string) {
  return openPackageIndex(pkg, new TextEncoder().encode(password));
}

describe('end-to-end: export -> import -> password flow -> view', () => {
  it('two packages, shared password resolves both; wrong password rejected first', async () => {
    // --- Encrypt Images view: encode sources and export two packages ---
    const sourcesA = [pattern(40, 1), pattern(24, 2), pattern(16, 3)];
    const sourcesB = [pattern(32, 9)];
    const options = { lossless: true, quality: 100, effort: 7 };
    const jxlA = [];
    for (let i = 0; i < sourcesA.length; i++) {
      jxlA.push({
        name: `img-${i}`,
        fileName: `img-${i}.jxl`,
        codec: 'jxl' as const,
        data: new Uint8Array(await encodeJxl(sourcesA[i], options)),
      });
    }
    const jxlB = [{ name: 'solo', fileName: 'solo.jxl', codec: 'jxl' as const, data: new Uint8Array(await encodeJxl(sourcesB[0], options)) }];
    const pkgA = await buildPackage(jxlA, new TextEncoder().encode('shared-secret'));
    const pkgB = await buildPackage(jxlB, new TextEncoder().encode('shared-secret'));

    // --- Files > Import: parse headers ---
    const parsedA = parsePackage(pkgA);
    const parsedB = parsePackage(pkgB);
    expect(parsedA.imageCount).toBe(3);
    expect(parsedB.imageCount).toBe(1);

    // --- try-then-prompt: wrong password fails on both with auth error ---
    await expect(openWithPassword(parsedA, 'wrong')).rejects.toBeInstanceOf(AuthenticationError);
    await expect(openWithPassword(parsedB, 'wrong')).rejects.toBeInstanceOf(AuthenticationError);

    // --- correct password opens both ---
    const openA = await openWithPassword(parsedA, 'shared-secret');
    const openB = await openWithPassword(parsedB, 'shared-secret');
    expect(openA.index.entries.map((e) => e.name)).toEqual(['img-0', 'img-1', 'img-2']);
    expect(openB.index.entries.map((e) => e.name)).toEqual(['solo']);

    // --- viewer: decrypt + decode every image, verify pixels ---
    for (let i = 0; i < 3; i++) {
      const plain = decryptEntry(parsedA, i, openA.key);
      const img = await decodeJxl(plain.slice().buffer as ArrayBuffer);
      expect(img.width).toBe(sourcesA[i].width);
      expect(Array.from(img.data)).toEqual(Array.from(sourcesA[i].data));
    }
    const plainB = decryptEntry(parsedB, 0, openB.key);
    const imgB = await decodeJxl(plainB.slice().buffer as ArrayBuffer);
    expect(Array.from(imgB.data)).toEqual(Array.from(sourcesB[0].data));
  }, 120000);

  it('corrupt package is reported as malformed, never as auth failure', async () => {
    const pkg = await buildPackage(
      [{ name: 'x', fileName: 'x.jxl', codec: 'jxl' as const, data: new Uint8Array(await encodeJxl(pattern(8, 1), { lossless: true, quality: 100, effort: 1 })) }],
      new TextEncoder().encode('pw'),
    );
    const bad = pkg.slice(0, 30); // truncated header
    expect(() => parsePackage(bad)).toThrow(MalformedPackageError);
    expect(() => parsePackage(bad)).not.toThrow(AuthenticationError);
  }, 60000);
});
