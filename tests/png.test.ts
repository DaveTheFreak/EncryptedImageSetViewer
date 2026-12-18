import { describe, it, expect } from 'vitest';
import { inflateSync } from 'node:zlib';
import { encodePng } from '../src/core/png.js';
import type { RawImage } from '../src/core/jxl.js';

function img(w: number, h: number): RawImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = (i * 3) % 256;
    data[i * 4 + 1] = (i * 7) % 256;
    data[i * 4 + 2] = (i * 11) % 256;
    data[i * 4 + 3] = 255 - (i % 256);
  }
  return { width: w, height: h, data };
}

function parsePng(buf: Uint8Array) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) expect(buf[i]).toBe(sig[i]);
  let pos = 8;
  const chunks: { type: string; data: Uint8Array }[] = [];
  while (pos < buf.length) {
    const view = new DataView(buf.buffer, buf.byteOffset + pos);
    const len = view.getUint32(0, false);
    const type = new TextDecoder().decode(buf.subarray(pos + 4, pos + 8));
    chunks.push({ type, data: buf.subarray(pos + 8, pos + 8 + len) });
    pos += 12 + len;
  }
  return chunks;
}

describe('png encoder (lossless compressed 8-bit RGBA)', () => {
  it('produces a valid PNG structure with correct IHDR', async () => {
    const png = await encodePng(img(17, 9));
    const chunks = parsePng(png);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    const ihdr = new DataView(chunks[0].data.buffer, chunks[0].data.byteOffset);
    expect(ihdr.getUint32(0, false)).toBe(17);
    expect(ihdr.getUint32(4, false)).toBe(9);
    expect(chunks[0].data[8]).toBe(8); // bit depth
    expect(chunks[0].data[9]).toBe(6); // RGBA
  });

  it('IDAT is a real zlib stream that inflates to filter-0 scanlines matching the source pixels', async () => {
    const image = img(33, 21);
    const png = await encodePng(image);
    const chunks = parsePng(png);
    const idat = chunks.find((c) => c.type === 'IDAT')!;
    // zlib header: CMF 0x78 (deflate, 32K window); FLG check bits must make (CMF*256+FLG) % 31 == 0
    expect(idat.data[0] & 0x0f).toBe(8);
    expect((idat.data[0] * 256 + idat.data[1]) % 31).toBe(0);
    // and it must actually be compressed, not stored blocks
    expect(idat.data.length).toBeLessThan(33 * 21 * 4);
    const raw = new Uint8Array(inflateSync(Buffer.from(idat.data)));
    const stride = 33 * 4;
    expect(raw.length).toBe(21 * (stride + 1));
    for (let y = 0; y < 21; y++) {
      expect(raw[y * (stride + 1)]).toBe(0); // filter none
      for (let x = 0; x < stride; x++) {
        expect(raw[y * (stride + 1) + 1 + x]).toBe(image.data[y * stride + x]);
      }
    }
  });

  it('handles a 1x1 image and rejects invalid input', async () => {
    const png = await encodePng({ width: 1, height: 1, data: new Uint8ClampedArray([10, 20, 30, 40]) });
    expect(parsePng(png).length).toBe(3);
    await expect(encodePng({ width: 2, height: 2, data: new Uint8ClampedArray(4) })).rejects.toThrow();
  });

  it('compresses repetitive data well below the raw size (still lossless)', async () => {
    const flat = { width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4).fill(128) };
    const png = await encodePng(flat);
    expect(png.length).toBeLessThan(64 * 64 * 4 / 10);
    const chunks = parsePng(png);
    const idat = chunks.find((c) => c.type === 'IDAT')!;
    const raw = new Uint8Array(inflateSync(Buffer.from(idat.data)));
    expect(raw.length).toBe(64 * (64 * 4 + 1));
    expect(Array.from(raw.subarray(1, 5))).toEqual([128, 128, 128, 128]);
  });
});
