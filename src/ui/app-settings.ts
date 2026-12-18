/**
 * App-level settings (savegame = localStorage, non-critical UI prefs only —
 * never passwords, keys or image data):
 *  - webgpu:         render via WebGPU when available (else Canvas2D fallback)
 *  - browserDecode:  decode JXL with the browser's native decoder (else WASM)
 *  - enable64:       use the 64-bit (memory64) JXL encoder when the browser
 *                    supports it (else the 32-bit 2 GB-capped one) — default ON
 * All three default to ON.
 */

import { perfLog } from './perflog.js';

export interface AppSettings {
  webgpu: boolean;
  browserDecode: boolean;
  enable64: boolean;
}

const KEY = 'jxlp-app-settings-v1';

const DEFAULTS: AppSettings = { webgpu: true, browserDecode: true, enable64: true };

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
    };
    perfLog('settings-load', { schema: 'stored', webgpu: s.webgpu ? 1 : 0, browserDecode: s.browserDecode ? 1 : 0, enable64: s.enable64 ? 1 : 0 });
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
