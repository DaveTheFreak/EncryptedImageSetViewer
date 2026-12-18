/**
 * Mathematical lens model for chromatic aberration (DOM-free, unit-tested).
 *
 * Physics: glass refracts shorter wavelengths more (dispersion), described by
 * the Sellmeier equation n(λ). A thin lens' focal length follows the
 * lensmaker's equation 1/f = (n−1)(1/R1 − 1/R2), so each color channel gets a
 * slightly different focal length and therefore a slightly different image
 * magnification m(λ) = f(λ)/f(green). A point at normalized image radius s is
 * displaced radially by Δ = s·(m(λ)−1) — the transverse chromatic aberration.
 * Positive Δ = outward (red), negative = inward (blue).
 */

/** Sellmeier coefficients for N-BK7 borosilicate crown glass (λ in µm). */
export const SELLMEIER_NBK7 = {
  b: [1.03961212, 0.231792344, 1.01046945],
  c: [0.00600069867, 0.0200179144, 103.560653],
} as const;

/** Representative wavelengths for the R/G/B channels, in µm. */
export const WL = { red: 0.61, green: 0.55, blue: 0.47 } as const;

/** Refractive index at wavelength lambdaUm via the Sellmeier equation. */
export function refractiveIndex(lambdaUm: number, coeffs: typeof SELLMEIER_NBK7 = SELLMEIER_NBK7): number {
  const l2 = lambdaUm * lambdaUm;
  let n2 = 1;
  for (let i = 0; i < 3; i++) n2 += coeffs.b[i] * (l2 / (l2 - coeffs.c[i]));
  return Math.sqrt(n2);
}

/** Biconvex singlet radii of curvature, mm. */
export const LENS_R1_MM = 100;
export const LENS_R2_MM = -100;

/** Focal length (mm) of the thin lens for refractive index n (lensmaker). */
export function focalLengthMm(n: number): number {
  return 1 / ((n - 1) * (1 / LENS_R1_MM - 1 / LENS_R2_MM));
}

const F_GREEN = focalLengthMm(refractiveIndex(WL.green));

/** Relative image magnification of channel λ vs green: m(λ) = f(λ)/f(green). */
export function channelScale(lambdaUm: number): number {
  return focalLengthMm(refractiveIndex(lambdaUm)) / F_GREEN;
}

/**
 * Radial chromatic displacement (uv units) of channel λ at normalized image
 * radius s (0 = center, 1 = corner). Δ(s) = s·(m(λ)−1): linear in radius,
 * exactly what a simple spherical lens produces.
 */
export function lensCaShift(s: number, lambdaUm: number): number {
  return s * (channelScale(lambdaUm) - 1);
}
