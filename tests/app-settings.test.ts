// @vitest-environment jsdom
/**
 * App settings (File > Settings): defaults are ON, toggles persist to the
 * savegame (localStorage) and reload correctly.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getAppSettings, isWebGpuEnabled, isBrowserDecodeEnabled, updateAppSettings } from '../src/ui/app-settings.js';

describe('app-settings savegame', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to webgpu + browser decode ON', () => {
    expect(isWebGpuEnabled()).toBe(true);
    expect(isBrowserDecodeEnabled()).toBe(true);
    expect(getAppSettings()).toEqual({ webgpu: true, browserDecode: true });
  });

  it('persists toggles to localStorage', () => {
    updateAppSettings({ webgpu: false, browserDecode: false });
    expect(isWebGpuEnabled()).toBe(false);
    expect(isBrowserDecodeEnabled()).toBe(false);
    expect(JSON.parse(localStorage.getItem('jxlp-app-settings-v1')!)).toEqual({ webgpu: false, browserDecode: false });
  });

  it('a corrupt savegame at startup falls back to defaults', async () => {
    localStorage.setItem('jxlp-app-settings-v1', '{not json');
    vi.resetModules();
    const fresh = await import('../src/ui/app-settings.js');
    expect(fresh.getAppSettings()).toEqual({ webgpu: true, browserDecode: true });
    vi.resetModules();
  });
});
