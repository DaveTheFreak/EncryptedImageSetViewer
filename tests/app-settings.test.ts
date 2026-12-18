// @vitest-environment jsdom
/**
 * App settings (File > Settings): defaults are ON, toggles persist to the
 * savegame (localStorage) and reload correctly.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getAppSettings, isWebGpuEnabled, isBrowserDecodeEnabled, is64BitEncoderEnabled, updateAppSettings } from '../src/ui/app-settings.js';

describe('app-settings savegame', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to webgpu + browser decode + 64-bit encoder ON', () => {
    expect(isWebGpuEnabled()).toBe(true);
    expect(isBrowserDecodeEnabled()).toBe(true);
    expect(is64BitEncoderEnabled()).toBe(true);
    expect(getAppSettings()).toEqual({ webgpu: true, browserDecode: true, enable64: true });
  });

  it('enable64 defaults to ON and persists when toggled', () => {
    expect(is64BitEncoderEnabled()).toBe(true);
    updateAppSettings({ enable64: false });
    expect(is64BitEncoderEnabled()).toBe(false);
    expect(JSON.parse(localStorage.getItem('jxlp-app-settings-v1')!).enable64).toBe(false);
    updateAppSettings({ enable64: true });
  });

  it('legacy savegame flag forceDisable64 is inverted into enable64', async () => {
    localStorage.setItem('jxlp-app-settings-v1', JSON.stringify({ webgpu: true, browserDecode: true, forceDisable64: true }));
    vi.resetModules();
    const fresh = await import('../src/ui/app-settings.js');
    expect(fresh.is64BitEncoderEnabled()).toBe(false);
    expect(fresh.getAppSettings().enable64).toBe(false);
    vi.resetModules();
  });

  it('persists toggles to localStorage', () => {
    updateAppSettings({ webgpu: false, browserDecode: false });
    expect(isWebGpuEnabled()).toBe(false);
    expect(isBrowserDecodeEnabled()).toBe(false);
    expect(JSON.parse(localStorage.getItem('jxlp-app-settings-v1')!)).toEqual({ webgpu: false, browserDecode: false, enable64: true });
  });

  it('a corrupt savegame at startup falls back to defaults', async () => {
    localStorage.setItem('jxlp-app-settings-v1', '{not json');
    vi.resetModules();
    const fresh = await import('../src/ui/app-settings.js');
    expect(fresh.getAppSettings()).toEqual({ webgpu: true, browserDecode: true, enable64: true });
    vi.resetModules();
  });
});
