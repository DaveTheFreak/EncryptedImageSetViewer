// @vitest-environment jsdom
/**
 * Startup feature detection + Settings greying-out:
 *  - detectWebGpuAvailable(): faked supported / fallback-only / not supported
 *  - probeNativeJxlDecode(): faked native JXL support on/off
 *  - the Settings checkboxes must be disabled when a feature is unavailable
 *  - the "Enable Browser Encoding" toggle must force the WASM decode path
 *    even when native decoding is available
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { detectWebGpuAvailable } from '../src/ui/renderer.js';
import { setFeatureAvailability, getFeatureAvailability } from '../src/ui/app-settings.js';
import { SettingsView } from '../src/ui/settings-view.js';

const gpuDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'gpu');
const savedCreateImageBitmap = (globalThis as any).createImageBitmap;
const savedOffscreenCanvas = (globalThis as any).OffscreenCanvas;

beforeEach(() => {
  localStorage.clear();
  if (gpuDesc) Object.defineProperty(Navigator.prototype, 'gpu', gpuDesc);
  else delete (Navigator.prototype as any).gpu;
});

afterEach(() => {
  delete (globalThis as any).createImageBitmap;
  if (savedCreateImageBitmap === undefined) delete (globalThis as any).createImageBitmap;
  else (globalThis as any).createImageBitmap = savedCreateImageBitmap;
  if (savedOffscreenCanvas === undefined) delete (globalThis as any).OffscreenCanvas;
  else (globalThis as any).OffscreenCanvas = savedOffscreenCanvas;
  if (gpuDesc) Object.defineProperty(Navigator.prototype, 'gpu', gpuDesc);
});

function fakeGpu(adapter: unknown, fallbackAdapter: unknown = null) {
  Object.defineProperty(Navigator.prototype, 'gpu', {
    configurable: true,
    value: {
      requestAdapter: (opts?: { forceFallbackAdapter?: boolean }) =>
        Promise.resolve(opts?.forceFallbackAdapter ? fallbackAdapter : adapter),
    },
  });
}

describe('detectWebGpuAvailable', () => {
  it('false when navigator.gpu is missing (faked not supported)', async () => {
    delete (Navigator.prototype as any).gpu;
    expect(await detectWebGpuAvailable()).toBe(false);
  });

  it('true when a default adapter exists', async () => {
    fakeGpu({ isFallbackAdapter: false });
    expect(await detectWebGpuAvailable()).toBe(true);
  });

  it('true via forceFallbackAdapter when default is null', async () => {
    fakeGpu(null, { isFallbackAdapter: true });
    expect(await detectWebGpuAvailable()).toBe(true);
  });

  it('false when both default and fallback are null', async () => {
    fakeGpu(null, null);
    expect(await detectWebGpuAvailable()).toBe(false);
  });
});

describe('native JXL probe (faked support)', () => {
  async function freshJxl() {
    vi.resetModules();
    return import('../src/core/jxl.js');
  }

  it('false when createImageBitmap/OffscreenCanvas are missing (faked not supported)', async () => {
    delete (globalThis as any).createImageBitmap;
    delete (globalThis as any).OffscreenCanvas;
    const jxl = await freshJxl();
    expect(await jxl.probeNativeJxlDecode()).toBe(false);
  });

  it('true when the browser decodes the probe image, and the toggle forces WASM anyway', async () => {
    (globalThis as any).createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
    (globalThis as any).OffscreenCanvas = class {
      width: number; height: number;
      constructor(w: number, h: number) { this.width = w; this.height = h; }
      getContext() {
        return {
          drawImage() {},
          getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(7), width: w, height: h }),
        };
      }
    };
    const jxl = await freshJxl();
    expect(await jxl.probeNativeJxlDecode()).toBe(true);

    // real 1x1 image through the real encoder
    const src = { width: 1, height: 1, data: new Uint8ClampedArray([200, 100, 50, 255]) };
    const buf = await jxl.encodeJxl(src, { lossless: true, quality: 100, effort: 1 });

    // toggle ON -> native path (our fake returns all-7 pixels)
    jxl.setNativeJxlEnabled(true);
    const nat = await jxl.decodeJxlWithBackend(buf);
    expect(nat.backend).toBe('native');
    expect(nat.image.data[0]).toBe(7);

    // toggle OFF -> WASM path even though native is "available" (real pixels back)
    jxl.setNativeJxlEnabled(false);
    const wasm = await jxl.decodeJxlWithBackend(buf);
    expect(wasm.backend).toBe('wasm');
    expect(Array.from(wasm.image.data)).toEqual([200, 100, 50, 255]);
    // availability probe is unaffected by the toggle
    expect(await jxl.probeNativeJxlDecode()).toBe(true);
  }, 60000);
});

describe('Settings view greying-out', () => {
  function makeView() {
    const pool: any = { setNativeJxlEnabled: () => {}, setEncoder64Allowed: () => Promise.resolve(), probeEncoder64: () => Promise.resolve(true) };
    const view = new SettingsView({
      worker: pool,
      isActive: () => true,
      onBack: () => {},
      onWebGpuChanged: () => {},
      onEncoder64Changed: () => {},
    });
    document.body.append(view.root);
    view.refresh();
    return view;
  }

  it('checkboxes enabled when features are available', () => {
    setFeatureAvailability({ webgpu: true, nativeDecode: true, memory64: true });
    const view = makeView();
    const gpu = document.querySelector('#set-webgpu') as HTMLInputElement;
    const bdec = document.querySelector('#set-browserdecode') as HTMLInputElement;
    expect(gpu.disabled).toBe(false);
    expect(bdec.disabled).toBe(false);
    expect((document.querySelector('#set-webgpu-row') as HTMLLabelElement).title).toBe('off = Canvas2D rendering');
    view.root.remove();
  });

  it('checkboxes greyed out + hinted when features are NOT available (faked)', () => {
    setFeatureAvailability({ webgpu: false, nativeDecode: false, memory64: false });
    const view = makeView();
    const gpu = document.querySelector('#set-webgpu') as HTMLInputElement;
    const bdec = document.querySelector('#set-browserdecode') as HTMLInputElement;
    expect(gpu.disabled).toBe(true);
    expect(bdec.disabled).toBe(true);
    expect((document.querySelector('#set-webgpu-row') as HTMLLabelElement).title).toBe('not supported in this browser');
    expect((document.querySelector('#set-browserdecode-row') as HTMLLabelElement).title).toBe('not supported in this browser');
    view.root.remove();
  });

  it('availability defaults to "available" before the startup probe resolves', () => {
    setFeatureAvailability(null as any);
    expect(getFeatureAvailability()).toEqual({ webgpu: true, nativeDecode: true, memory64: true });
  });
});
