import { describe, it, expect } from 'vitest';

import {
  FORMATS,
  formatForCodec,
  formatForFileName,
  codecFromFileName,
  extensionForCodec,
  acceptedExtensions,
  acceptedFormatsHint,
  isPhotoFileName,
} from '../src/core/formats.js';

describe('format registry', () => {
  it('extensionForCodec maps stored codecs to their canonical extension', () => {
    expect(extensionForCodec('jxl')).toBe('.jxl');
    expect(extensionForCodec('png')).toBe('.png');
    expect(extensionForCodec('jpeg')).toBe('.jpg');
    expect(extensionForCodec('heic')).toBe('.heic');
    expect(extensionForCodec('avif')).toBe('.avif');
    expect(extensionForCodec('other')).toBeNull(); // keep original name
  });

  it('officially supported decode formats are exactly JXL, HEIC, AVIF, JPEG, PNG', () => {
    const accepted = FORMATS.filter((f) => f.accepted).map((f) => f.codec).sort();
    expect(accepted).toEqual(['avif', 'heic', 'jpeg', 'jxl', 'png']);
    expect(acceptedFormatsHint()).toBe('JPEG XL, HEIC/HEIF, AVIF, JPEG, PNG');
    expect(acceptedExtensions().sort()).toEqual(['.avif', '.heic', '.heif', '.jpeg', '.jpg', '.jxl', '.png']);
  });

  it('codecFromFileName maps extensions via the registry', () => {
    expect(codecFromFileName('a.JXL')).toBe('jxl');
    expect(codecFromFileName('a.png')).toBe('png');
    expect(codecFromFileName('a.JPG')).toBe('jpeg');
    expect(codecFromFileName('a.jpeg')).toBe('jpeg');
    expect(codecFromFileName('a.heic')).toBe('heic');
    expect(codecFromFileName('a.HEIF')).toBe('heic');
    expect(codecFromFileName('a.avif')).toBe('avif');
    expect(codecFromFileName('a.webp')).toBe('other'); // not officially supported anymore
    expect(codecFromFileName('noext')).toBe('other');
  });

  it('formatForCodec falls back to other; formatForFileName returns null for unknown', () => {
    expect(formatForCodec('jxl').label).toBe('JPEG XL');
    expect(formatForCodec('other').codec).toBe('other');
    expect(formatForFileName('x.png')?.codec).toBe('png');
    expect(formatForFileName('x.tiff')).toBeNull();
  });

  it('every accepted format has a decoder; sniffers wired for formats that support them', () => {
    for (const f of FORMATS.filter((f) => f.accepted)) {
      expect(typeof f.decode).toBe('function');
      expect(f.extensions.length).toBeGreaterThan(0);
    }
    expect(formatForCodec('png').sniffDims).not.toBeNull();
    expect(formatForCodec('jpeg').sniffDims).not.toBeNull();
    expect(formatForCodec('heic').sniffDims).not.toBeNull();
    expect(formatForCodec('avif').sniffDims).not.toBeNull();
  });

  it('photo-like flag drives size estimation', () => {
    expect(isPhotoFileName('a.jpg')).toBe(true);
    expect(isPhotoFileName('a.heic')).toBe(true);
    expect(isPhotoFileName('a.avif')).toBe(true);
    expect(isPhotoFileName('a.png')).toBe(false);
    expect(isPhotoFileName('a.jxl')).toBe(false);
    expect(isPhotoFileName('a.webp')).toBe(false);
  });
});
