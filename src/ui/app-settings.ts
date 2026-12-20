/**
 * App-level settings (savegame = localStorage, non-critical UI prefs only —
 * never passwords, keys or image data):
 *  - webgpu:         render via WebGPU when available (else Canvas2D fallback)
 *  - browserDecode:  decode JXL with the browser's native decoder (else WASM)
 *  - enable64:       use the 64-bit (memory64) JXL encoder when the browser
 *                    supports it (else the 32-bit 2 GB-capped one) — default ON
 *  - maxDecodeRes:  viewing-decode cap in K (1–8), 9 = unlimited — default 8 (8K)
 * All three toggles default to ON.
 */

import { perfLog } from './perflog.js';

export interface AppSettings {
  webgpu: boolean;
  browserDecode: boolean;
  enable64: boolean;
  /** 1–8 = cap viewing decode at N K long edge; 9 = unlimited (full resolution). */
  maxDecodeRes: number;
}

const KEY = 'jxlp-app-settings-v1';

export const MAX_DECODE_RES_UNLIMITED = 9;

const DEFAULTS: AppSettings = { webgpu: true, browserDecode: true, enable64: true, maxDecodeRes: 8 };

/** Slider value -> viewing-decode long-edge cap in pixels; 0 = no cap. */
export function maxDecodeResPixels(v: number): number {
  return v >= MAX_DECODE_RES_UNLIMITED ? 0 : Math.max(1, Math.round(v)) * 1024;
}

function load(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) {
      perfLog('settings-load', { schema: 'default', webgpu: 1, browserDecode: 1, enable64: 1 });
      return { ...DEFAULTS };
    }
    const p = JSON.parse(raw) as Partial<AppSettings>;
    const s = {
      webgpu: p.webgpu !== false,
      browserDecode: p.browserDecode !== false,
      // legacy savegames stored the inverse flag forceDisable64
      enable64: p.enable64 !== undefined ? p.enable64 : (p as { forceDisable64?: boolean }).forceDisable64 !== true,
      maxDecodeRes: Number.isFinite(p.maxDecodeRes) ? Math.min(MAX_DECODE_RES_UNLIMITED, Math.max(1, Math.round(p.maxDecodeRes as number))) : DEFAULTS.maxDecodeRes,
    };
    perfLog('settings-load', { schema: 'stored', webgpu: s.webgpu ? 1 : 0, browserDecode: s.browserDecode ? 1 : 0, enable64: s.enable64 ? 1 : 0, maxDecodeRes: s.maxDecodeRes });
    return s;
  } catch {
    perfLog('settings-load', { schema: 'corrupt', webgpu: 1, browserDecode: 1, enable64: 1 });
    return { ...DEFAULTS };
  }
}

let current: AppSettings = load();

export function getAppSettings(): AppSettings {
  return { ...current };
}

export function isWebGpuEnabled(): boolean {
  return current.webgpu;
}

export function isBrowserDecodeEnabled(): boolean {
  return current.browserDecode;
}

export function is64BitEncoderEnabled(): boolean {
  return current.enable64;
}

export function getMaxDecodeRes(): number {
  return current.maxDecodeRes;
}

export function updateAppSettings(p: Partial<AppSettings>): AppSettings {
  current = { ...current, ...p };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* storage blocked: keep in-memory */
  }
  return { ...current };
}

/**
 * Startup feature detection (WebGPU usable? native JXL decode usable?). Settings
 * checkboxes for unavailable features are greyed out. null = not detected yet
 * (treated as available until the startup probe resolves).
 */
export interface FeatureAvailability {
  webgpu: boolean;
  nativeDecode: boolean;
  memory64: boolean;
}

let availability: FeatureAvailability | null = null;

export function setFeatureAvailability(a: FeatureAvailability): void {
  availability = a;
}

export function getFeatureAvailability(): FeatureAvailability {
  return availability ?? { webgpu: true, nativeDecode: true, memory64: true };
}
