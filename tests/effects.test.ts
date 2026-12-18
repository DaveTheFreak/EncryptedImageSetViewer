import { describe, it, expect } from 'vitest';
import { applyEffectsCpu, caShiftRed, caShiftBlue, getEffectSettings, setEffectSettings, DEFAULT_EFFECT_SETTINGS, NO_EFFECTS, type RenderEffects } from '../src/ui/renderer.js';
import { lensCaShift, WL } from '../src/core/lens.js';
import type { RawImage } from '../src/core/jxl.js';

function gradient(size: number): RawImage {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      data[i] = (x * 37) % 256; // R = sawtooth in x: any sub-pixel-rounded shift changes it
      data[i + 1] = 128; // G = flat (must stay)
      data[i + 2] = (y * 53) % 256; // B = sawtooth in y
      data[i + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

const CA: RenderEffects = { chromaticAberration: true, vignette: false };
const VIG: RenderEffects = { chromaticAberration: false, vignette: true };
const BOTH: RenderEffects = { chromaticAberration: true, vignette: true };

describe('render effects (CPU path)', () => {
  it('returns the same image untouched when no effect is active', () => {
    const img = gradient(9);
    expect(applyEffectsCpu(img, NO_EFFECTS)).toBe(img);
  });

  it('never mutates the source pixels', () => {
    const img = gradient(9);
    const before = Array.from(img.data);
    applyEffectsCpu(img, BOTH);
    expect(Array.from(img.data)).toEqual(before);
  });

  it('chromatic aberration: center sharp, fringe towards the edges', () => {
    const size = 2049;
    const img = gradient(size);
    const out = applyEffectsCpu(img, CA);
    const at = (im: RawImage, x: number, y: number) => Array.from(im.data.slice((y * size + x) * 4, (y * size + x) * 4 + 4));
    // center: s ~ 0 -> no shift
    expect(at(out, 1024, 1024)).toEqual(at(img, 1024, 1024));
    // inside the dead zone (s ~ 0.45): still perfectly sharp
    expect(at(out, 1676, 1024)).toEqual(at(img, 1676, 1024));
    // off-axis edge point (s ~ 0.88): R and B shifted, G stays
    // (at the extreme border outward sampling clamps, so probe slightly inside)
    const eOut = at(out, 2000, 200);
    const eSrc = at(img, 2000, 200);
    expect(eOut[0]).not.toBe(eSrc[0]);
    expect(eOut[2]).not.toBe(eSrc[2]);
    expect(eOut[1]).toBe(eSrc[1]);
    // near-corner (s ~ 0.96): fringe present
    const cOut = at(out, 10, 10);
    const cSrc = at(img, 10, 10);
    expect(cOut[0]).not.toBe(cSrc[0]);
  });

  it('lens-model falloff: sharp to the default circle radius, then linear, blue stronger than red', () => {
    const dead = DEFAULT_EFFECT_SETTINGS.caCircle;
    expect(caShiftRed(0)).toBeCloseTo(0, 15);
    expect(caShiftBlue(0)).toBeCloseTo(0, 15);
    // dead zone: nothing before the default circle radius
    expect(caShiftRed(dead - 0.05)).toBeCloseTo(0, 15);
    expect(caShiftBlue(dead - 0.05)).toBeCloseTo(0, 15);
    // beyond the dead zone: linear in radius
    expect(caShiftRed(0.8)).toBeCloseTo(((0.8 - dead) / (1 - dead)) * caShiftRed(1), 12);
    expect(caShiftBlue(0.8)).toBeCloseTo(((0.8 - dead) / (1 - dead)) * caShiftBlue(1), 12);
    expect(caShiftRed(1)).toBeGreaterThan(0); // red outward
    expect(caShiftBlue(1)).toBeLessThan(0); // blue inward
    expect(Math.abs(caShiftBlue(1))).toBeGreaterThan(caShiftRed(1)); // blue fringe stronger
    // monotonic growth beyond the dead zone
    expect(caShiftRed(0.9)).toBeGreaterThan(caShiftRed(0.7));
    expect(Math.abs(caShiftBlue(0.9))).toBeGreaterThan(Math.abs(caShiftBlue(0.7)));
    // intensity follows the default setting
    expect(caShiftRed(1)).toBeCloseTo(DEFAULT_EFFECT_SETTINGS.caIntensity * lensCaShift(1, WL.red), 15);
    expect(caShiftBlue(1)).toBeCloseTo(DEFAULT_EFFECT_SETTINGS.caIntensity * lensCaShift(1, WL.blue), 15);
  });

  it('effect settings: defaults, clamping, live effect on shifts', () => {
    const d = getEffectSettings();
    expect(d).toEqual(DEFAULT_EFFECT_SETTINGS);
    // clamping
    const applied = setEffectSettings({ caIntensity: 5, caCircle: -1, vigIntensity: 0.7 });
    expect(applied.caIntensity).toBe(1);
    expect(applied.caCircle).toBe(0);
    expect(applied.vigIntensity).toBe(0.7);
    // shifts follow the new intensity/circle
    expect(caShiftRed(1)).toBeCloseTo(1 * lensCaShift(1, WL.red), 15); // circle 0 -> no dead zone
    expect(caShiftRed(0.5)).toBeCloseTo(0.5 * caShiftRed(1), 12);
    // restore defaults for the other tests
    setEffectSettings({ ...DEFAULT_EFFECT_SETTINGS });
    expect(caShiftRed(1)).toBeCloseTo(DEFAULT_EFFECT_SETTINGS.caIntensity * lensCaShift(1, WL.red), 15);
  });

  it('de-banding: flat dark area gets bleed+dither, bright and busy areas stay clean, intensity 0 = no-op', () => {
    const size = 64;
    const data = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        // left half flat black (banding-prone), right half flat bright
        const lum = x < size / 2 ? 0 : 200;
        data[i * 4] = lum; data[i * 4 + 1] = lum; data[i * 4 + 2] = lum; data[i * 4 + 3] = 255;
      }
    }
    // one noisy column in the bright half: high gradient -> must stay untouched
    for (let y = 0; y < size; y++) {
      const i = y * size + (size - 2);
      data[i * 4] = y % 2 ? 200 : 0; data[i * 4 + 1] = data[i * 4]; data[i * 4 + 2] = data[i * 4];
    }
    const img: RawImage = { width: size, height: size, data };
    const fx = { chromaticAberration: false, vignette: false, deband: true };
    const out = applyEffectsCpu(img, fx);
    const darkVals = new Set<number>();
    let brightSame = true;
    let noisyColSame = true;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        if (x < size / 2 - 1) darkVals.add(out.data[i * 4]); // interior of dark half (away from the edge)
        else if (x === size - 2) { if (out.data[i * 4] !== data[i * 4]) noisyColSame = false; }
        else if (x > size / 2 && out.data[i * 4] !== 200) brightSame = false;
      }
    }
    expect(darkVals.size).toBeGreaterThanOrEqual(2); // dithered in the flat dark area
    expect(brightSame).toBe(true); // flat bright area untouched
    expect(noisyColSame).toBe(true); // high-gradient column untouched
    // intensity 0 -> bit-identical
    setEffectSettings({ debandIntensity: 0 });
    const out0 = applyEffectsCpu(img, fx);
    expect(Array.from(out0.data)).toEqual(Array.from(img.data));
    setEffectSettings({ ...DEFAULT_EFFECT_SETTINGS });
  });

  it('vignette: corners darker than center, alpha stays 255', () => {
    const size = 65;
    // flat gray image so only the vignette can change luminance
    const data = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i++) { data[i * 4] = 200; data[i * 4 + 1] = 200; data[i * 4 + 2] = 200; data[i * 4 + 3] = 255; }
    const img: RawImage = { width: size, height: size, data };
    const out = applyEffectsCpu(img, VIG);
    const lum = (x: number, y: number) => {
      const i = (y * size + x) * 4;
      return out.data[i] + out.data[i + 1] + out.data[i + 2];
    };
    expect(lum(32, 32)).toBe(600); // center untouched
    expect(lum(0, 0)).toBeLessThan(600);
    expect(lum(size - 1, size - 1)).toBeLessThan(600);
    // wide circle of original brightness: at s=0.4 (inside the flat zone) nothing changes
    expect(lum(14, 32)).toBe(600);
    // just past the falloff start (s=0.6) only slightly darkened, corner much darker
    const mid = lum(5, 32);
    expect(mid).toBeGreaterThan(570);
    expect(lum(0, 0)).toBeLessThan(mid);
    expect(out.data[3]).toBe(255);
    expect(out.data[(32 * size + 32) * 4 + 3]).toBe(255);
  });

  it('fringe is zero at the center and grows with distance from it', () => {
    const size = 2049;
    const img = gradient(size);
    const out = applyEffectsCpu(img, CA);
    const shiftAt = (x: number, y: number) => Math.abs(out.data[(y * size + x) * 4] - img.data[(y * size + x) * 4]);
    const dCenter = shiftAt(1024, 1024); // s ~ 0
    const dDead = shiftAt(1676, 1024); // s ~ 0.45, inside the dead zone
    const dEdge = shiftAt(2000, 200); // s ~ 0.88
    const dCorner = shiftAt(10, 10); // s ~ 0.96
    expect(dCenter).toBe(0);
    expect(dDead).toBe(0);
    expect(dEdge).toBeGreaterThan(0);
    expect(dCorner).toBeGreaterThan(0);
  });
});
