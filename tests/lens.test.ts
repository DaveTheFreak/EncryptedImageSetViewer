import { describe, it, expect } from 'vitest';
import { refractiveIndex, focalLengthMm, channelScale, lensCaShift, WL, SELLMEIER_NBK7 } from '../src/core/lens.js';

describe('lens model (Sellmeier + lensmaker)', () => {
  it('N-BK7 refractive index matches published values and disperses normally', () => {
    expect(refractiveIndex(0.55, SELLMEIER_NBK7)).toBeGreaterThan(1.517);
    expect(refractiveIndex(0.55, SELLMEIER_NBK7)).toBeLessThan(1.52); // n(550nm) ~ 1.5185
    expect(refractiveIndex(0.61)).toBeGreaterThan(1.514);
    expect(refractiveIndex(0.61)).toBeLessThan(1.517); // n(610nm) ~ 1.5159
    expect(refractiveIndex(0.47)).toBeGreaterThan(1.521);
    expect(refractiveIndex(0.47)).toBeLessThan(1.526); // n(470nm) ~ 1.5245
    // normal dispersion: blue bends more than green, green more than red
    expect(refractiveIndex(WL.blue)).toBeGreaterThan(refractiveIndex(WL.green));
    expect(refractiveIndex(WL.green)).toBeGreaterThan(refractiveIndex(WL.red));
  });

  it('lensmaker focal length: higher n -> shorter focal length', () => {
    const fGreen = focalLengthMm(refractiveIndex(WL.green));
    expect(fGreen).toBeGreaterThan(0);
    expect(focalLengthMm(refractiveIndex(WL.blue))).toBeLessThan(fGreen);
    expect(focalLengthMm(refractiveIndex(WL.red))).toBeGreaterThan(fGreen);
  });

  it('channel scales: red magnifies slightly, blue shrinks more (asymmetric fringe)', () => {
    expect(channelScale(WL.green)).toBeCloseTo(1, 12);
    expect(channelScale(WL.red)).toBeGreaterThan(1);
    expect(channelScale(WL.blue)).toBeLessThan(1);
    expect(Math.abs(channelScale(WL.blue) - 1)).toBeGreaterThan(Math.abs(channelScale(WL.red) - 1));
  });

  it('displacement is zero at the center and linear in radius', () => {
    expect(lensCaShift(0, WL.red)).toBeCloseTo(0, 15);
    expect(lensCaShift(0, WL.blue)).toBeCloseTo(0, 15);
    expect(lensCaShift(0.5, WL.red)).toBeCloseTo(0.5 * lensCaShift(1, WL.red), 12);
    expect(lensCaShift(0.5, WL.blue)).toBeCloseTo(0.5 * lensCaShift(1, WL.blue), 12);
    // red outward (positive), blue inward (negative)
    expect(lensCaShift(1, WL.red)).toBeGreaterThan(0);
    expect(lensCaShift(1, WL.blue)).toBeLessThan(0);
  });
});
