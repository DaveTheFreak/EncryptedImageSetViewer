/**
 * Renderer abstraction. Primary: WebGPU (canvas configured with
 * navigator.gpu). Fallback: Canvas 2D. Feature-detected at startup.
 * Only the image itself goes through the GPU path.
 *
 * Optional post effects (camera-look, applied at render time only — the
 * decoded source pixels are never modified):
 *  - chromaticAberration: radial RGB fringe that grows towards the edges
 *  - vignette: subtle darkening towards the corners
 */
import type { RawImage } from '../core/jxl.js';
import { lensCaShift, WL } from '../core/lens.js';
import { perfLog } from './perflog.js';
import { isWebGpuEnabled } from './app-settings.js';

export interface RenderEffects {
  chromaticAberration: boolean;
  vignette: boolean;
  /** De-banding: luminance-weighted dither that breaks up banding in dark areas. */
  deband?: boolean;
}

export const NO_EFFECTS: RenderEffects = { chromaticAberration: false, vignette: false, deband: false };

export interface Renderer {
  readonly kind: 'webgpu' | 'canvas2d';
  render(image: RawImage, fx: RenderEffects): void;
  /** Background preparation (texture upload / effect bake) so the next render of this image is instant. */
  prewarm(image: RawImage, fx: RenderEffects): void;
  clear(): void;
  dispose(): void;
}

/**
 * Startup feature check: is WebGPU actually usable here? (navigator.gpu present
 * AND an adapter obtainable — default or software fallback). Used to grey out
 * the "Enable WebGPU" checkbox in Settings when it can't work at all.
 */
export async function detectWebGpuAvailable(): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) return false;
    let adapter = await navigator.gpu.requestAdapter();
    if (!adapter) adapter = await navigator.gpu.requestAdapter({ forceFallbackAdapter: true });
    return !!adapter;
  } catch {
    return false;
  }
}

/** Reason of the last WebGPU init attempt that fell back to 2D (null = none / succeeded). */
let lastGpuInitError: string | null = null;
export function getLastGpuInitError(): string | null {
  return lastGpuInitError;
}

export async function createRenderer(canvas: HTMLCanvasElement, onGpuError?: (err: unknown) => void): Promise<Renderer> {
  if (isWebGpuEnabled() && typeof navigator !== 'undefined' && 'gpu' in navigator && navigator.gpu) {
    try {
      const r = await createWebGPURenderer(canvas, onGpuError);
      lastGpuInitError = null;
      perfLog('renderer-init', { kind: 'webgpu' });
      return r;
    } catch (err) {
      lastGpuInitError = String(err).slice(0, 160);
      perfLog('renderer-init', { kind: 'canvas2d', reason: lastGpuInitError });
      // fall through to 2D
    }
  } else {
    lastGpuInitError = null;
    perfLog('renderer-init', { kind: 'canvas2d', reason: isWebGpuEnabled() ? 'navigator.gpu missing' : 'disabled in Settings' });
  }
  return createCanvas2DRenderer(canvas);
}

// Effect strengths. s = normalized radius: 0 at the image center, 1 at the
// farthest corner (aspect-corrected).
// Chromatic aberration is simulated physically (see core/lens.ts): Sellmeier
// dispersion of N-BK7 glass -> per-channel focal length (lensmaker) ->
// relative magnification m(λ) -> radial displacement Δ = s·(m(λ)−1).
// On top of the physics: a sharp dead zone up to caCircle of the radius (the
// well-corrected inner image circle of a real camera lens), with the linear
// lens falloff beyond it, scaled by caIntensity. All three are user settings,
// persisted locally (non-critical UI prefs only).

export interface EffectSettings {
  /** CA strength multiplier (1 = raw singlet). */
  caIntensity: number;
  /** Fraction of the radius that stays sharp (dead zone). */
  caCircle: number;
  /** Vignette max border darkening (0..1). */
  vigIntensity: number;
  /** De-banding dither amplitude (0..1; max ~2/255 per channel). */
  debandIntensity: number;
  /** Luminance below which de-banding is fully active (0..1). */
  debandDarkness: number;
}

export const DEFAULT_EFFECT_SETTINGS: EffectSettings = {
  caIntensity: 0.21,
  caCircle: 0.45,
  vigIntensity: 0.4,
  debandIntensity: 0.8,
  debandDarkness: 0.1,
};

const SETTINGS_KEY = 'jxlp-settings-v1';

let current: EffectSettings = { ...DEFAULT_EFFECT_SETTINGS };
/**
 * In-memory copy of the persisted settings. Navigation must be able to revert
 * unsaved live-preview changes without a synchronous localStorage read on
 * every image switch, so the persisted state is mirrored here and only
 * loadEffectSettings()/setEffectSettings() touch storage.
 */
let persisted: EffectSettings = { ...DEFAULT_EFFECT_SETTINGS };

function clampSettings(s: EffectSettings): EffectSettings {
  return {
    caIntensity: Math.min(1, Math.max(0, s.caIntensity)),
    caCircle: Math.min(0.9, Math.max(0, s.caCircle)),
    vigIntensity: Math.min(1, Math.max(0, s.vigIntensity)),
    debandIntensity: Math.min(1, Math.max(0, s.debandIntensity)),
    debandDarkness: Math.min(1, Math.max(0.01, s.debandDarkness)),
  };
}

/** Load persisted settings (non-critical UI prefs only) from localStorage; falls back to defaults when nothing is stored. */
export function loadEffectSettings(): void {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) {
      current = { ...DEFAULT_EFFECT_SETTINGS };
      persisted = { ...DEFAULT_EFFECT_SETTINGS };
      return;
    }
    const parsed = JSON.parse(raw) as Partial<EffectSettings>;
    persisted = clampSettings({ ...DEFAULT_EFFECT_SETTINGS, ...parsed });
    current = { ...persisted };
  } catch {
    /* corrupt settings -> defaults */
    current = { ...DEFAULT_EFFECT_SETTINGS };
    persisted = { ...DEFAULT_EFFECT_SETTINGS };
  }
}

/**
 * Revert the in-memory (possibly live-previewed) settings to the persisted
 * snapshot without any storage I/O — used on image navigation and Cancel.
 */
export function revertEffectSettings(): void {
  current = { ...persisted };
}

export function getEffectSettings(): EffectSettings {
  return { ...current };
}

/** Update settings in memory only (clamped) — used for live preview. */
export function updateEffectSettings(s: Partial<EffectSettings>): EffectSettings {
  current = clampSettings({ ...current, ...s });
  return { ...current };
}

/** Update + persist settings (clamped) — used when the user hits Apply. */
export function setEffectSettings(s: Partial<EffectSettings>): EffectSettings {
  const applied = updateEffectSettings(s);
  persisted = { ...current };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(current));
  } catch {
    /* storage full/blocked: keep in-memory value */
  }
  return applied;
}

loadEffectSettings();

/** Radius mapped through the dead zone: 0 up to caCircle, then 0..1 linear. */
function caRadius(s: number): number {
  const dead = current.caCircle;
  return Math.max(s - dead, 0) / Math.max(1 - dead, 1e-4);
}

/** Outward (red) channel displacement in uv units at normalized radius s. */
export function caShiftRed(s: number): number {
  return current.caIntensity * lensCaShift(caRadius(s), WL.red);
}

/** Inward (blue) channel displacement in uv units at normalized radius s (negative). */
export function caShiftBlue(s: number): number {
  return current.caIntensity * lensCaShift(caRadius(s), WL.blue);
}

// Vignette: keep a wide circle of original brightness around the center
// (flat until s=0.55), then darken smoothly towards the borders.
const VIG_START = 0.55; // s at which darkening begins

const WGSL = /* wgsl */ `
struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};
struct Fx {
  res: vec2f,     // image width/height in px
  ca: f32,        // chromatic aberration on/off
  vig: f32,       // vignette on/off
  db: f32,        // de-banding on/off
  caSr: f32,      // red channel shift per unit t (from settings)
  caSb: f32,      // blue channel shift per unit t (from settings)
  caDead: f32,    // dead-zone radius (from settings)
  vigK: f32,      // vignette strength (from settings)
  dbK: f32,       // de-band dither amplitude (from settings)
  dbDark: f32,    // luminance threshold below which debanding is active
};
@vertex
fn vs(@builtin(vertex_index) i: u32) -> VOut {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var out: VOut;
  out.pos = vec4f(p[i], 0.0, 1.0);
  // WebGPU NDC y=+1 is the top of the canvas; texture v=0 is the image top.
  out.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);
  return out;
}
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> fx: Fx;
@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let aspect = fx.res.x / fx.res.y;
  // aspect-corrected vector from the image center, uv space
  let d = (in.uv - vec2f(0.5, 0.5)) * vec2f(aspect, 1.0);
  let len = length(d);
  let s = clamp(len / (0.5 * sqrt(aspect * aspect + 1.0)), 0.0, 1.0); // 0 center, 1 corner
  // IMPORTANT: every textureSample must run in UNIFORM control flow — Tint
  // (Chromium) rejects textureSample inside data-dependent conditionals, which
  // invalidated the whole pipeline and forced the 2D fallback. All texel fetches
  // are therefore hoisted to the top; the effect math below uses select() with
  // the (possibly non-uniform) conditions, which is allowed, and is numerically
  // identical to the previous branchy version (band = 0 -> exact no-op).
  let c0 = textureSample(tex, samp, in.uv);
  let px = vec2f(1.0, 1.0) / fx.res;
  let cxp = textureSample(tex, samp, in.uv + vec2f(px.x, 0.0));
  let cyp = textureSample(tex, samp, in.uv + vec2f(0.0, px.y));
  let cxm = textureSample(tex, samp, in.uv - vec2f(px.x, 0.0));
  let cym = textureSample(tex, samp, in.uv - vec2f(0.0, px.y));
  let dir = select(vec2f(0.0, 0.0), d / max(len, 1e-6), len > 1e-6);
  let t = max(s - fx.caDead, 0.0) / max(1.0 - fx.caDead, 1e-4);
  let caR = textureSample(tex, samp, in.uv + dir * (fx.caSr * t)).r;
  let caB = textureSample(tex, samp, in.uv + dir * (fx.caSb * t)).b;
  // chromatic aberration: radial fringe from the physical lens model with a
  // sharp inner dead zone: R displaced outward, B inward, linear beyond it
  var col: vec4f = select(c0, vec4f(caR, c0.g, caB, 1.0), fx.ca > 0.5);
  if (fx.vig > 0.5) {
    // flat center up to VIG_START, smoothstep falloff to the corner
    let vt = smoothstep(${VIG_START.toFixed(2)}, 1.0, s);
    col = vec4f(col.rgb * (1.0 - fx.vigK * vt), 1.0);
  }
  // De-banding (Resolve-style): banding lives in dark, low-gradient areas.
  // Computed unconditionally from the hoisted texels; gated via select() so the
  // result matches the old branchy version exactly (dark<=0.001 / band<=0.001
  // contribute exactly 0).
  let lum = dot(col.rgb, vec3f(0.2126, 0.7152, 0.0722));
  let dark = 1.0 - smoothstep(0.0, fx.dbDark, lum);
  let gx = cxp.rgb - c0.rgb;
  let gy = cyp.rgb - c0.rgb;
  let grad = max(abs(gx.r) + abs(gx.g) + abs(gx.b), abs(gy.r) + abs(gy.g) + abs(gy.b));
  let bandRaw = dark * (1.0 - smoothstep(0.004, 0.03, grad));
  let band = select(0.0, bandRaw, (dark > 0.001) && (bandRaw > 0.001));
  let avg = (c0.rgb * 2.0 + gx + gy + cxm.rgb + cym.rgb) * 0.2;
  let dbK = select(0.0, fx.dbK, fx.db > 0.5);
  col = vec4f(mix(col.rgb, avg, band * dbK * 0.6), 1.0);
  let B = array<f32, 16>(0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
  let bi = (u32(in.uv.y * fx.res.y) % 4u) * 4u + (u32(in.uv.x * fx.res.x) % 4u);
  let n = (B[bi] / 16.0 - 0.5) * dbK * band * (3.5 / 255.0);
  col = vec4f(col.rgb + vec3f(n), 1.0);
  return col;
}
`;

async function createWebGPURenderer(canvas: HTMLCanvasElement, onGpuError?: (err: unknown) => void): Promise<Renderer> {
  const gpu = navigator.gpu;
  // environment probe: is GPU access blocked at browser level? WebGL2 context
  // creation is a good proxy; also record secure-context / isolation flags
  // (both required for WebGPU in Chromium).
  let webgl2 = 'unavailable';
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      webgl2 = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : 'ok-no-ext';
    } else {
      webgl2 = 'no-context';
    }
  } catch {
    webgl2 = 'error';
  }
  perfLog('webgpu-probe', {
    hasGpu: 1,
    secureContext: typeof isSecureContext !== 'undefined' && isSecureContext ? 1 : 0,
    crossOriginIsolated: typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated ? 1 : 0,
    webgl2: webgl2.slice(0, 80),
    ua: navigator.userAgent.slice(0, 100),
    platform: navigator.platform ?? '',
  });
  // Some browsers (e.g. Brave/Chrome with GPU process restrictions or only
  // software GL available) return null from a plain requestAdapter() — retry
  // with forceFallbackAdapter so WebGPU still works via SwiftShader instead of
  // dropping to the 2D renderer.
  let t = performance.now();
  let adapter = await gpu.requestAdapter();
  perfLog('webgpu-adapter', { attempt: 'default', result: adapter ? 'ok' : 'null', ms: Math.round(performance.now() - t) });
  if (!adapter) {
    t = performance.now();
    adapter = await gpu.requestAdapter({ forceFallbackAdapter: true });
    perfLog('webgpu-adapter', { attempt: 'forceFallbackAdapter', result: adapter ? 'ok' : 'null', ms: Math.round(performance.now() - t) });
  }
  if (!adapter) throw new Error('WebGPU adapter unavailable (default and fallback)');
  const ainfo = (adapter as unknown as { info?: { vendor?: string; architecture?: string; description?: string; device?: string } }).info;
  perfLog('webgpu-adapter', { result: 'ok', vendor: ainfo?.vendor ?? '', architecture: ainfo?.architecture ?? '', device: ainfo?.device ?? '', description: ainfo?.description ?? '' });
  let device: GPUDevice;
  try {
    device = await adapter.requestDevice();
    perfLog('webgpu-device', { result: 'ok', maxTex2D: device.limits.maxTextureDimension2D, maxStorageBufMB: Math.round(device.limits.maxStorageBufferBindingSize / 1e6) });
  } catch (err) {
    // device request can also fail on tight default limits — retry once with
    // explicitly minimal requirements before giving up
    perfLog('webgpu-device', { result: 'failed', error: String(err).slice(0, 120) });
    device = await adapter.requestDevice({ requiredLimits: {} });
    perfLog('webgpu-device', { result: 'ok-after-retry', maxTex2D: device.limits.maxTextureDimension2D });
  }
  // Driver/shader validation errors surface asynchronously here and do NOT
  // throw from render() — without this hook they would leave a black canvas.
  let gpuFailed = false;
  device.onuncapturederror = (e) => {
    gpuFailed = true;
    perfLog('webgpu-uncaptured-error', { msg: String((e.error as Error | undefined)?.message ?? e.error).slice(0, 200) });
    onGpuError?.(e.error);
  };
  // Device loss (e.g. OS reclaims GPU memory while another app renders) does
  // NOT fire uncapturederror — without this, every queue op silently no-ops
  // and the canvas stays cleared (white) with nothing in the perf log.
  device.lost.then((info) => {
    gpuFailed = true;
    perfLog('webgpu-device-lost', { reason: info.reason, msg: String(info.message).slice(0, 200) });
    onGpuError?.(new Error(`WebGPU device lost: ${info.message || info.reason}`));
  });
  // Always use the browser's preferred canvas format: on HDR/10-bit displays
  // the browser picks the right target itself, and forcing rgba16float made
  // the canvas render black on some HDR setups.
  const format = gpu.getPreferredCanvasFormat();

  const module = device.createShaderModule({ code: WGSL });
  try {
    const ci = await module.getCompilationInfo();
    for (const m of ci.messages) {
      perfLog('webgpu-shader', { severity: m.type, line: m.lineNum, msg: m.message.slice(0, 160) });
    }
  } catch {
    /* older engines without getCompilationInfo */
  }
  device.pushErrorScope('validation');
  const pipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module, entryPoint: 'vs' },
    fragment: { module, entryPoint: 'fs', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });
  const pipelineErr = await device.popErrorScope();
  if (pipelineErr) perfLog('webgpu-pipeline', { error: String(pipelineErr.message).slice(0, 200) });
  // Only NOW touch the canvas: a canvas that received a webgpu context can never
  // provide a 2d context, so acquire it after everything that can fail — if
  // WebGPU init throws above, the canvas stays clean for the 2D fallback.
  const ctx = canvas.getContext('webgpu');
  if (!ctx) throw new Error('webgpu canvas context unavailable');
  ctx.configure({ device, format, alphaMode: 'opaque' });
  const sampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  const bindGroupLayout = pipeline.getBindGroupLayout(0);
  const uniformBuf = device.createBuffer({
    size: 48, // res.xy + 9 f32 (padded to 16-byte multiple)
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  let texture: GPUTexture | null = null;
  let bindGroup: GPUBindGroup | null = null;
  // LRU of uploaded textures keyed by the image object: navigating back to a
  // cached image skips the full-size re-upload. Byte-budgeted (not
  // count-based): a 4K texture is ~33 MB, an 8K one ~132 MB, so a fixed count
  // either wastes VRAM on small images or thrashes on huge ones.
  const TEX_CACHE_BUDGET = 1.5 * 1024 * 1024 * 1024;
  const texCache = new Map<RawImage, { tex: GPUTexture; bytes: number }>();
  let texCacheBytes = 0;
  const evictTex = (): void => {
    // evict least-recently-used textures until the budget fits; always keep the
    // newest entry (it is the one about to be rendered)
    while (texCache.size > 1 && texCacheBytes > TEX_CACHE_BUDGET) {
      const oldest = texCache.keys().next().value as RawImage;
      const old = texCache.get(oldest);
      texCache.delete(oldest);
      if (old) {
        old.tex.destroy();
        texCacheBytes -= old.bytes;
      }
    }
  };
  const putTex = (image: RawImage, tex: GPUTexture): void => {
    const bytes = image.width * image.height * 4;
    texCache.set(image, { tex, bytes });
    texCacheBytes += bytes;
    evictTex();
  };
  const touchTex = (image: RawImage): void => {
    const e = texCache.get(image);
    if (e) {
      texCache.delete(image);
      texCache.set(image, e);
    }
  };

  return {
    kind: 'webgpu',
    render(image: RawImage, fx: RenderEffects): void {
      if (gpuFailed) throw new Error('WebGPU render error (device validation failed)');
      const maxDim = device.limits.maxTextureDimension2D;
      // only touch the backing store when the size actually changes — assigning
      // width/height (even the same value) clears and reallocates the canvas
      const cw = Math.min(image.width, maxDim);
      const ch = Math.min(image.height, maxDim);
      if (canvas.width !== cw) canvas.width = cw;
      if (canvas.height !== ch) canvas.height = ch;

      let cached = texCache.get(image);
      if (cached) touchTex(image); // mark as recently used
      if (!cached || cached.tex.width !== image.width || cached.tex.height !== image.height) {
        // never destroy the previously shown texture here — it may still be a
        // live cache entry for another image; eviction owns destruction
        const tu0 = performance.now();
        const tex = device.createTexture({
          size: [image.width, image.height],
          format: 'rgba8unorm',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        device.queue.writeTexture(
          { texture: tex },
          image.data as unknown as BufferSource,
          { bytesPerRow: image.width * 4 },
          [image.width, image.height],
        );
        // an upload on the render path means prewarm didn't cover this image —
        // log it so starvation is visible in the perf log
        perfLog('tex-upload-on-render', { w: image.width, h: image.height, bytes: image.width * image.height * 4, ms: Math.round(performance.now() - tu0) });
        putTex(image, tex);
        cached = texCache.get(image)!;
      }
      texture = cached.tex;
      const es = getEffectSettings();
      device.queue.writeBuffer(
        uniformBuf,
        0,
        new Float32Array([
          image.width,
          image.height,
          fx.chromaticAberration ? 1 : 0,
          fx.vignette ? 1 : 0,
          fx.deband ? 1 : 0,
          es.caIntensity * lensCaShift(1, WL.red), // shader t reaches 1 at the corner
          es.caIntensity * lensCaShift(1, WL.blue),
          es.caCircle,
          es.vigIntensity,
          es.debandIntensity,
          es.debandDarkness,
        ]),
      );
      bindGroup = device.createBindGroup({
        layout: bindGroupLayout,
        entries: [
          { binding: 0, resource: sampler },
          { binding: 1, resource: texture.createView() },
          { binding: 2, resource: { buffer: uniformBuf } },
        ],
      });

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: ctx.getCurrentTexture().createView(),
            loadOp: 'clear',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            storeOp: 'store',
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
    prewarm(image: RawImage): void {
      // upload into the texture LRU so the first render of this image skips the full-size copy
      if (gpuFailed) return;
      if (texCache.has(image)) {
        touchTex(image);
        return;
      }
      const t = device.createTexture({
        size: [image.width, image.height],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      device.queue.writeTexture({ texture: t }, image.data as unknown as BufferSource, { bytesPerRow: image.width * 4 }, [image.width, image.height]);
      putTex(image, t);
    },
    clear(): void {
      texture = null;
      for (const e of texCache.values()) e.tex.destroy();
      texCache.clear();
      texCacheBytes = 0;
      if (canvas.width !== 1) canvas.width = 1;
      if (canvas.height !== 1) canvas.height = 1;
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          { view: ctx.getCurrentTexture().createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store' },
        ],
      });
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
    dispose(): void {
      texture = null; // textures are owned (and destroyed) by texCache
      for (const e of texCache.values()) e.tex.destroy();
      texCache.clear();
      texCacheBytes = 0;
      uniformBuf.destroy();
      device.destroy();
    },
  };
}

/**
 * CPU implementation of the same effects for the Canvas 2D fallback.
 * Never mutates the source image; writes into a fresh buffer.
 */
export function applyEffectsCpu(image: RawImage, fx: RenderEffects): RawImage {
  if (!fx.chromaticAberration && !fx.vignette && !fx.deband) return image;
  const { width, height, data } = image;
  const out = new Uint8ClampedArray(data.length);
  const aspect = width / height;
  const corner = 0.5 * Math.sqrt(aspect * aspect + 1); // uv distance center->corner
  const invW = 1 / width;
  const invH = 1 / height;
  const sample = (x: number, y: number, ch: number): number => {
    if (x < 0) x = 0; else if (x >= width) x = width - 1;
    if (y < 0) y = 0; else if (y >= height) y = height - 1;
    return data[(y * width + x) * 4 + ch];
  };
  for (let y = 0; y < height; y++) {
    const dy = y * invH - 0.5;
    for (let x = 0; x < width; x++) {
      const dx = (x * invW - 0.5) * aspect;
      const len = Math.sqrt(dx * dx + dy * dy);
      const s = Math.min(len / corner, 1); // 0 center, 1 corner
      const o = (y * width + x) * 4;
      let r: number, g: number, b: number;
      if (fx.chromaticAberration) {
        let sxr = 0, syr = 0, sxb = 0, syb = 0;
        if (len > 1e-6) {
          const sr = caShiftRed(s) / len; // uv units per unit dir
          const sb = caShiftBlue(s) / len;
          sxr = Math.round(dx * sr * width);
          syr = Math.round(dy * sr * height);
          sxb = Math.round(dx * sb * width);
          syb = Math.round(dy * sb * height);
        }
        r = sample(x + sxr, y + syr, 0);
        g = data[o + 1];
        b = sample(x + sxb, y + syb, 2);
      } else {
        r = data[o]; g = data[o + 1]; b = data[o + 2];
      }
      if (fx.vignette) {
        // flat center up to VIG_START, then smoothstep falloff to the corner
        let t = (s - VIG_START) / (1 - VIG_START);
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        t = t * t * (3 - 2 * t);
        const m = 1 - current.vigIntensity * t;
        r *= m; g *= m; b *= m;
      }
      if (fx.deband) {
        // De-banding (Resolve-style), mirrors the WGSL path: in dark, flat
        // areas, bleed a little of the 4-neighbor average into the pixel and
        // add a very subtle 4x4 Bayer dither. Bright/busy areas stay clean.
        const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; // normalized, like the shader
        const dark = Math.min(Math.max(1 - lum / current.debandDarkness, 0), 1); // 1 at black, 0 at >= threshold
        if (dark > 0.001) {
          const gxr = sample(x + 1, y, 0) - data[o];
          const gxg = sample(x + 1, y, 1) - data[o + 1];
          const gxb = sample(x + 1, y, 2) - data[o + 2];
          const gyr = sample(x, y + 1, 0) - data[o];
          const gyg = sample(x, y + 1, 1) - data[o + 1];
          const gyb = sample(x, y + 1, 2) - data[o + 2];
          const grad = Math.abs(gxr) + Math.abs(gxg) + Math.abs(gxb) + Math.abs(gyr) + Math.abs(gyg) + Math.abs(gyb);
          // smoothstep(0.004*255, 0.03*255, grad) inverted
          const t = Math.min(Math.max((grad / 255 - 0.004) / (0.03 - 0.004), 0), 1);
          const band = dark * (1 - t * t * (3 - 2 * t));
          if (band > 0.001) {
            // luminance-only bleed: one average instead of per-channel (3x fewer reads)
            const lum255 = 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2];
            const avg = (lum255 + sample(x + 1, y, 0) + sample(x - 1, y, 0) + sample(x, y + 1, 0) + sample(x, y - 1, 0)) / 5;
            const mixB = band * current.debandIntensity * 0.6;
            const d = (avg - lum255) * mixB;
            r += d; g += d; b += d;
            const B = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
            const n = (B[(y % 4) * 4 + (x % 4)] / 16 - 0.5) * current.debandIntensity * band * 3.5;
            r += n; g += n; b += n;
          }
        }
      }
      out[o] = r; out[o + 1] = g; out[o + 2] = b;
      out[o + 3] = 255;
    }
  }
  return { width, height, data: out };
}

export function createCanvas2DRenderer(canvas: HTMLCanvasElement): Renderer {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas context unavailable');
  // Cache the post-effect output per (image, fx) so revisiting an image is a
  // plain canvas blit instead of re-running the full CPU effect pipeline.
  const outCache = new Map<RawImage, { fxKey: string; out: HTMLCanvasElement; bytes: number }>();
  // byte-budgeted (not count-based) so paging back through big sets stays cached
  const OUT_CACHE_BUDGET = 1.5 * 1024 * 1024 * 1024;
  let outCacheBytes = 0;
  const fxKey = (fx: RenderEffects): string => {
    const s = getEffectSettings();
    return [fx.chromaticAberration, fx.vignette, fx.deband, s.caIntensity, s.caCircle, s.vigIntensity, s.debandIntensity, s.debandDarkness].join('|');
  };
  const bake = (image: RawImage, fx: RenderEffects): void => {
    const key = fxKey(fx);
    const existing = outCache.get(image);
    if (existing && existing.fxKey === key) {
      outCache.delete(image);
      outCache.set(image, existing); // mark recently used
      return;
    }
    const out = applyEffectsCpu(image, fx);
    const c = document.createElement('canvas');
    c.width = out.width;
    c.height = out.height;
    const octx = c.getContext('2d');
    if (!octx) throw new Error('2D canvas context unavailable');
    octx.putImageData(new ImageData(out.data as Uint8ClampedArray<ArrayBuffer>, out.width, out.height), 0, 0);
    if (existing) { existing.out.width = 1; existing.out.height = 1; outCacheBytes -= existing.bytes; }
    const bytes = out.width * out.height * 4;
    outCache.set(image, { fxKey: key, out: c, bytes });
    outCacheBytes += bytes;
    while (outCache.size > 1 && outCacheBytes > OUT_CACHE_BUDGET) {
      const oldest = outCache.keys().next().value as RawImage;
      if (oldest === undefined) break;
      const old = outCache.get(oldest);
      outCache.delete(oldest);
      if (old) { old.out.width = 1; old.out.height = 1; outCacheBytes -= old.bytes; }
    }
  };
  // raw (effect-free) canvases so a not-yet-baked image can be shown instantly
  const rawCache = new Map<RawImage, HTMLCanvasElement>();
  const RAW_CACHE_MAX = 4;
  let lastPresented: RawImage | null = null;
  const blit = (c: HTMLCanvasElement): void => {
    if (canvas.width !== c.width) canvas.width = c.width;
    if (canvas.height !== c.height) canvas.height = c.height;
    ctx.drawImage(c, 0, 0);
  };
  const rawOf = (image: RawImage): HTMLCanvasElement => {
    let c = rawCache.get(image);
    if (!c) {
      c = document.createElement('canvas');
      c.width = image.width;
      c.height = image.height;
      const octx = c.getContext('2d');
      if (!octx) throw new Error('2D canvas context unavailable');
      octx.putImageData(new ImageData(image.data as Uint8ClampedArray<ArrayBuffer>, image.width, image.height), 0, 0);
      rawCache.set(image, c);
      if (rawCache.size > RAW_CACHE_MAX) {
        const oldest = rawCache.keys().next().value as RawImage;
        rawCache.delete(oldest);
      }
    }
    return c;
  };
  return {
    kind: 'canvas2d',
    render(image: RawImage, fx: RenderEffects): void {
      lastPresented = image;
      const key = fxKey(fx);
      const entry = outCache.get(image);
      if (entry && entry.fxKey === key) {
        outCache.delete(image);
        outCache.set(image, entry); // mark recently used
        blit(entry.out);
        return;
      }
      // not baked yet: show the raw image immediately, bake in the background,
      // and swap in the effect output as soon as it is ready (only if this image
      // is still the one on screen)
      blit(rawOf(image));
      setTimeout(() => {
        try {
          bake(image, fx);
        } catch {
          return;
        }
        if (lastPresented === image) {
          const done = outCache.get(image);
          if (done) blit(done.out);
        }
      }, 0);
    },
    prewarm(image: RawImage, fx: RenderEffects): void {
      // bake the effect output in the background so the next render is a blit
      bake(image, fx);
    },
    clear(): void {
      for (const e of outCache.values()) { e.out.width = 1; e.out.height = 1; }
      outCache.clear();
      outCacheBytes = 0;
      rawCache.clear();
      lastPresented = null;
      if (canvas.width !== 1) canvas.width = 1;
      if (canvas.height !== 1) canvas.height = 1;
      ctx.clearRect(0, 0, 1, 1);
    },
    dispose(): void {
      /* nothing to release */
    },
  };
}
