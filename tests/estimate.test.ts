import { describe, it, expect } from 'vitest';

import {
  estimateEntryBytes,
  estimatePackageBytes,
  formatBytes,
  isPhotoFileName,
  ENTRY_OVERHEAD_BYTES,
} from '../src/core/estimate.js';

describe('size estimator', () => {
  it('store mode is exact: file size + container overhead', () => {
    const items = [
      { fileSize: 1_000_000, photo: true },
      { fileSize: 500_000, photo: false },
    ];
    const total = estimatePackageBytes(items, 'store', true, 90);
    expect(total).toBeGreaterThanOrEqual(1_500_000 + 2 * ENTRY_OVERHEAD_BYTES);
    expect(estimateEntryBytes(items[0], 'store', true, 90)).toBe(1_000_000);
    expect(estimateEntryBytes(items[0], 'store', false, 10)).toBe(1_000_000); // quality irrelevant in store mode
  });

  it('lossless JXL: photo ratio ~0.30 of raw, graphics ~0.12, 20 MP encode budget applied', () => {
    // 8000x6000 photo (48 MP) capped to 20 MP -> raw ~80 MB -> ~24 MB
    const photo = estimateEntryBytes({ fileSize: 20_000_000, width: 8000, height: 6000, photo: true }, 'jxl', true, 100);
    const scale = Math.sqrt(20_000_000 / (8000 * 6000));
    const raw = Math.floor(8000 * scale) * Math.floor(6000 * scale) * 4;
    expect(photo).toBeCloseTo(raw * 0.30, -3);
    // small graphics image is not upscaled by the cap
    const gfx = estimateEntryBytes({ fileSize: 1000, width: 100, height: 100, photo: false }, 'jxl', true, 100);
    expect(gfx).toBeCloseTo(100 * 100 * 4 * 0.12, 5);
  });

  it('lossy JXL: lower quality -> smaller estimate, monotone in q', () => {
    const item = { fileSize: 10_000_000, width: 4000, height: 3000, photo: true };
    let prev = Infinity;
    for (const q of [100, 90, 75, 50, 25, 1]) {
      const e = estimateEntryBytes(item, 'jxl', false, q);
      expect(e).toBeLessThan(prev);
      prev = e;
    }
    // q=50 -> bpp = 2 -> raw * 0.25
    const raw = 4000 * 3000 * 4;
    expect(estimateEntryBytes(item, 'jxl', false, 50)).toBeCloseTo(raw * 0.25, -3);
  });

  it('stored entries (edit mode): lossless keeps size, lossy scales by quality factor', () => {
    const item = { fileSize: 2_000_000, photo: true, isStoredEntry: true };
    expect(estimateEntryBytes(item, 'jxl', true, 100)).toBe(2_000_000);
    expect(estimateEntryBytes(item, 'jxl', false, 50)).toBeCloseTo(2_000_000 * 0.25, -4);
    // store mode ignores isStoredEntry flag semantics — stored as-is either way
    expect(estimateEntryBytes(item, 'store', false, 50)).toBe(2_000_000);
  });

  it('no dimensions known: falls back to a file-size-based pixel guess', () => {
    const e = estimateEntryBytes({ fileSize: 4_000_000, photo: true }, 'jxl', true, 100);
    expect(e).toBeGreaterThan(0);
    expect(e).toBeLessThan(4_000_000 * 4); // sane bound
  });

  it('isPhotoFileName and formatBytes', () => {
    expect(isPhotoFileName('a.JPG')).toBe(true);
    expect(isPhotoFileName('a.avif')).toBe(true);
    expect(isPhotoFileName('a.png')).toBe(false);
    expect(isPhotoFileName('noext')).toBe(false);
    expect(formatBytes(1500 * 1024)).toBe('1.5 MB');
    expect(formatBytes(500)).toBe('1 KB');
  });
});
