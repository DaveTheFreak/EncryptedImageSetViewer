import { describe, it, expect } from 'vitest';
import { imageDimensionsFromBytes } from '../src/core/imagedims.js';

function png(w: number, h: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, w);
  dv.setUint32(20, h);
  return b;
}

function jpeg(w: number, h: number, withExifPad = 0): Uint8Array {
  const b = new Uint8Array(24 + 2 + 2 + withExifPad + 2 + 8 + 2);
  const dv = new DataView(b.buffer);
  b[0] = 0xff; b[1] = 0xd8; // SOI
  let i = 2;
  if (withExifPad > 0) {
    // APP1 segment with padding
    b[i] = 0xff; b[i + 1] = 0xe1;
    dv.setUint16(i + 2, withExifPad + 2);
    i += 2 + withExifPad + 2;
  }
  // SOF0
  b[i] = 0xff; b[i + 1] = 0xc0;
  dv.setUint16(i + 2, 8 + 2);
  dv.setUint16(i + 5, h);
  dv.setUint16(i + 7, w);
  return b;
}

describe('imageDimensionsFromBytes', () => {
  it('reads PNG IHDR', () => {
    expect(imageDimensionsFromBytes(png(7680, 4320))).toEqual({ width: 7680, height: 4320 });
  });
  it('reads JPEG SOF0', () => {
    expect(imageDimensionsFromBytes(jpeg(3840, 1920))).toEqual({ width: 3840, height: 1920 });
  });
  it('reads JPEG SOF2 after a padded APP1 (EXIF) segment', () => {
    expect(imageDimensionsFromBytes(jpeg(1240, 1754, 5000))).toEqual({ width: 1240, height: 1754 });
  });
  it('reads GIF and BMP', () => {
    const gif = new Uint8Array(24);
    gif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    new DataView(gif.buffer).setUint16(6, 800, true);
    new DataView(gif.buffer).setUint16(8, 600, true);
    expect(imageDimensionsFromBytes(gif)).toEqual({ width: 800, height: 600 });
    const bmp = new Uint8Array(30);
    bmp.set([0x42, 0x4d]);
    const dv = new DataView(bmp.buffer);
    dv.setUint32(18, 1024, true);
    dv.setInt32(22, -768, true);
    expect(imageDimensionsFromBytes(bmp)).toEqual({ width: 1024, height: 768 });
  });
  it('reads AVIF/HEIC dimensions from meta/iprp/ipco/ispe', () => {
    const box = (type: string, content: Uint8Array, full = 0): Uint8Array => {
      const head = new Uint8Array(8 + full);
      const dv = new DataView(head.buffer);
      dv.setUint32(0, 8 + full + content.length, false);
      head.set(new TextEncoder().encode(type), 4);
      const out = new Uint8Array(head.length + content.length);
      out.set(head);
      out.set(content, head.length);
      return out;
    };
    // ispe is a FullBox: 4 version/flags bytes, then width/height — included in b
    const ispe = box('ispe', (() => {
      const b = new Uint8Array(12);
      const dv = new DataView(b.buffer);
      dv.setUint32(4, 4032, false);
      dv.setUint32(8, 3024, false);
      return b;
    })());
    const ipco = box('ipco', ispe);
    const iprp = box('iprp', ipco);
    const meta = box('meta', iprp, 4);
    const ftyp = box('ftyp', new TextEncoder().encode('avif'));
    const file = new Uint8Array(ftyp.length + meta.length);
    file.set(ftyp);
    file.set(meta, ftyp.length);
    expect(imageDimensionsFromBytes(file)).toEqual({ width: 4032, height: 3024 });
  });
  it('picks the largest ispe (primary image), not the thumbnail ispe', () => {
    const box = (type: string, content: Uint8Array, full = 0): Uint8Array => {
      const h = new Uint8Array(8 + full);
      new DataView(h.buffer).setUint32(0, 8 + full + content.length, false);
      h.set(new TextEncoder().encode(type), 4);
      const out = new Uint8Array(h.length + content.length);
      out.set(h); out.set(content, h.length);
      return out;
    };
    const ispeBox = (w: number, h: number) => {
      const b = new Uint8Array(12);
      const dv = new DataView(b.buffer);
      dv.setUint32(4, w, false);
      dv.setUint32(8, h, false);
      return box('ispe', b);
    };
    // thumbnail ispe first, then the primary image — like real HEIC files
    const ipco = box('ipco', new Uint8Array([...ispeBox(512, 512), ...ispeBox(4744, 2672)]));
    const meta = box('meta', box('iprp', ipco), 4);
    const ftyp = box('ftyp', new TextEncoder().encode('heic'));
    const file = new Uint8Array(ftyp.length + meta.length);
    file.set(ftyp); file.set(meta, ftyp.length);
    expect(imageDimensionsFromBytes(file)).toEqual({ width: 4744, height: 2672 });
    // same via the tail scan
    const head = new Uint8Array(64);
    new DataView(head.buffer).setUint32(0, 28, false);
    head.set(new TextEncoder().encode('ftyp'), 4);
    head.set(new TextEncoder().encode('heic'), 8);
    const tail = new Uint8Array(64 + meta.length);
    tail.set(meta, 64);
    expect(imageDimensionsFromBytes(head, tail)).toEqual({ width: 4744, height: 2672 });
  });
  it('finds ispe in the file tail when meta sits after a huge mdat (HEIC layout)', () => {
    // head: ftyp + start of a multi-MB mdat (like the real HEIC examples)
    const head = new Uint8Array(64);
    const hdv = new DataView(head.buffer);
    hdv.setUint32(0, 28, false);
    head.set(new TextEncoder().encode('ftyp'), 4);
    head.set(new TextEncoder().encode('heic'), 8);
    hdv.setUint32(28, 5_000_000, false);
    head.set(new TextEncoder().encode('mdat'), 32);
    // tail: ...meta/iprp/ipco/ispe(4032x3024)
    const box = (type: string, content: Uint8Array, full = 0): Uint8Array => {
      const h = new Uint8Array(8 + full);
      new DataView(h.buffer).setUint32(0, 8 + full + content.length, false);
      h.set(new TextEncoder().encode(type), 4);
      const out = new Uint8Array(h.length + content.length);
      out.set(h); out.set(content, h.length);
      return out;
    };
    const ispeContent = new Uint8Array(12);
    const idv = new DataView(ispeContent.buffer);
    idv.setUint32(4, 4032, false);
    idv.setUint32(8, 3024, false);
    const meta = box('meta', box('iprp', box('ipco', box('ispe', ispeContent))), 4);
    const tail = new Uint8Array(64 + meta.length);
    tail.set(meta, 64);
    expect(imageDimensionsFromBytes(head)).toBeNull(); // head alone: meta beyond reach
    expect(imageDimensionsFromBytes(head, tail)).toEqual({ width: 4032, height: 3024 });
  });
  it('returns null for a truncated AVIF (meta claims more bytes than given)', () => {
    // ftyp box (12 bytes) + a meta box header claiming 1000 bytes, but only
    // 20 bytes of it are present
    const b = new Uint8Array(32);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 12, false);
    b.set(new TextEncoder().encode('ftyp'), 4);
    b.set(new TextEncoder().encode('avif'), 8);
    dv.setUint32(12, 1000, false);
    b.set(new TextEncoder().encode('meta'), 16);
    expect(imageDimensionsFromBytes(b)).toBeNull();
  });
  it('returns null for tiny or unknown input', () => {
    expect(imageDimensionsFromBytes(new Uint8Array(10))).toBeNull();
    expect(imageDimensionsFromBytes(new Uint8Array(64).fill(7))).toBeNull();
  });
});
