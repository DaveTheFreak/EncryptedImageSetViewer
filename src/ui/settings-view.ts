/**
 * Settings view (File > Settings) — a full window like Encrypt/Export Set.
 * Persisted toggles:
 *  - Enable WebGPU: off -> Canvas2D rendering (applied live by the main view)
 *  - Enable Browser Encoding: off -> JXL decode via WASM in all workers
 *  - Enable 64-bit JXL encoder: off -> always the 32-bit (2 GB capped) encoder, even on memory64 browsers
 * Features that the startup probe found unavailable are greyed out.
 */
import type { WorkerPool } from './worker-pool.js';
import { getAppSettings, updateAppSettings, getFeatureAvailability, maxDecodeResPixels, MAX_DECODE_RES_UNLIMITED } from './app-settings.js';
import { setNativeJxlEnabled as setNativeJxlEnabledMain, setEncoder64Allowed as setEncoder64AllowedMain, probeEncoder64 as probeEncoder64Main } from '../core/jxl.js';
import { toast } from './password-dialog.js';
import { perfLog } from './perflog.js';

export interface SettingsViewDeps {
  worker: WorkerPool;
  isActive: () => boolean;
  onBack: () => void;
  /** Called when the WebGPU toggle changes — the main view swaps the renderer live. */
  onWebGpuChanged: () => void;
  /** Called when the 64-bit encoder toggle changes — views re-evaluate their encoder-dependent hints. */
  onEncoder64Changed: () => void;
}

export class SettingsView {
  readonly root: HTMLDivElement;
  private deps: SettingsViewDeps;
  private gpuBox: HTMLInputElement;
  private gpuRow: HTMLLabelElement;
  private bdecBox: HTMLInputElement;
  private bdecRow: HTMLLabelElement;
  private enc64Box: HTMLInputElement;
  private enc64Row: HTMLLabelElement;
  private maxDecSlider: HTMLInputElement;
  private maxDecVal: HTMLSpanElement;

  constructor(deps: SettingsViewDeps) {
    this.deps = deps;
    this.root = document.createElement('div');
    this.root.className = 'view hidden';
    this.root.id = 'view-settings';
    this.root.innerHTML = `
      <header class="topbar">
        <button id="back-btn" class="btn">&larr; Back</button>
        <div class="topbar-title">Settings</div>
      </header>
      <div class="encrypt-body">
        <div class="settings-title">Main</div>
        <div class="settings-rows">
          <label class="setting-row settings-row" id="set-maxdec-row" for="set-maxdec" title="Maximum resolution used when decoding images for viewing (1K–8K, or unlimited = full resolution)">
            <span>Max decoding resolution</span>
            <input type="range" id="set-maxdec" min="1" max="9" step="1" value="8" />
            <span class="setting-val" id="set-maxdec-val">8K</span>
          </label>
        </div>
        <div class="settings-title">Developer</div>
        <div class="settings-rows">
          <label class="setting-row settings-row" id="set-webgpu-row" title="off = Canvas2D rendering">
            <input type="checkbox" id="set-webgpu" />
            <span>Enable WebGPU</span>
          </label>
          <label class="setting-row settings-row" id="set-browserdecode-row" title="off = decode JXL via WASM instead of the browser's native decoder">
            <input type="checkbox" id="set-browserdecode" />
            <span>Enable Browser Encoding</span>
          </label>
          <label class="setting-row settings-row" id="set-enable64-row" title="off = always use the 32-bit (2 GB capped) JXL encoder, even when this browser supports 64-bit WASM — for testing">
            <input type="checkbox" id="set-enable64" />
            <span>Enable 64-bit JXL encoder</span>
          </label>
        </div>
      </div>`;

    (this.root.querySelector('#back-btn') as HTMLButtonElement).addEventListener('click', () => this.deps.onBack());
    this.gpuBox = this.root.querySelector('#set-webgpu') as HTMLInputElement;
    this.gpuRow = this.root.querySelector('#set-webgpu-row') as HTMLLabelElement;
    this.bdecBox = this.root.querySelector('#set-browserdecode') as HTMLInputElement;
    this.bdecRow = this.root.querySelector('#set-browserdecode-row') as HTMLLabelElement;
    this.enc64Box = this.root.querySelector('#set-enable64') as HTMLInputElement;
    this.enc64Row = this.root.querySelector('#set-enable64-row') as HTMLLabelElement;

    // Max decoding resolution slider: 1–8 = cap viewing decode at N K long
    // edge, 9 = unlimited (full resolution). Persisted in the savegame and
    // broadcast to every worker's decode path.
    this.maxDecSlider = this.root.querySelector('#set-maxdec') as HTMLInputElement;
    this.maxDecVal = this.root.querySelector('#set-maxdec-val') as HTMLSpanElement;
    this.maxDecSlider.oninput = () => {
      const v = Number(this.maxDecSlider.value);
      this.maxDecVal.textContent = v >= MAX_DECODE_RES_UNLIMITED ? 'unlimited' : `${v}K`;
    };
    this.maxDecSlider.onchange = () => {
      const v = Math.min(MAX_DECODE_RES_UNLIMITED, Math.max(1, Math.round(Number(this.maxDecSlider.value))));
      updateAppSettings({ maxDecodeRes: v });
      perfLog('settings', { maxDecodeRes: v });
      void this.deps.worker.setMaxDecodeRes(maxDecodeResPixels(v));
    };

    this.gpuBox.onchange = () => {
      updateAppSettings({ webgpu: this.gpuBox.checked });
      perfLog('settings', { webgpu: this.gpuBox.checked ? 1 : 0 });
      this.deps.onWebGpuChanged();
    };
    this.bdecBox.onchange = () => {
      updateAppSettings({ browserDecode: this.bdecBox.checked });
      perfLog('settings', { browserDecode: this.bdecBox.checked ? 1 : 0 });
      // main-thread copy (probe/toast) + every worker (actual decode path)
      setNativeJxlEnabledMain(this.bdecBox.checked);
      this.deps.worker.setNativeJxlEnabled(this.bdecBox.checked);
      toast(this.bdecBox.checked ? 'Browser (native) JXL decoding enabled' : 'WASM JXL decoding enabled');
    };
    this.enc64Box.onchange = () => {
      const enabled = this.enc64Box.checked;
      updateAppSettings({ enable64: enabled });
      perfLog('settings', { enable64: enabled ? 1 : 0 });
      // main-thread copy (estimate/UI) + every worker (actual encode path),
      // then re-probe so the active encoder state is logged
      setEncoder64AllowedMain(enabled);
      // re-probe the main thread (has64BitEncoder is only true after a probe),
      // then let views re-evaluate their encoder-dependent hints
      void probeEncoder64Main().then((avail) => {
        perfLog('encoder64', { main: avail ? 1 : 0, enabled: enabled ? 1 : 0 });
        this.deps.onEncoder64Changed();
      });
      void this.deps.worker.setEncoder64Allowed(enabled).then(() => this.deps.worker.probeEncoder64()).then((avail) => {
        perfLog('encoder64', { worker: avail ? 1 : 0, enabled: enabled ? 1 : 0 });
      });
      toast(enabled ? '64-bit JXL encoder enabled (if this browser supports it)' : '64-bit JXL encoder disabled — 32-bit (20 MP cap) in use');
    };
    this.refresh();
  }

  /** Refresh checkbox states and availability greying (called each time the view opens). Hints live in the row tooltips (title). */
  refresh(): void {
    const s = getAppSettings();
    const avail = getFeatureAvailability();
    this.gpuBox.checked = s.webgpu;
    this.gpuBox.disabled = !avail.webgpu;
    this.gpuRow.title = avail.webgpu ? 'off = Canvas2D rendering' : 'not supported in this browser';
    this.bdecBox.checked = s.browserDecode;
    this.bdecBox.disabled = !avail.nativeDecode;
    this.bdecRow.title = avail.nativeDecode ? "off = decode JXL via WASM instead of the browser's native decoder" : 'not supported in this browser';
    this.enc64Box.checked = s.enable64;
    this.enc64Box.disabled = !avail.memory64;
    this.enc64Row.title = avail.memory64
      ? 'off = always use the 32-bit (2 GB capped) JXL encoder, even though this browser supports 64-bit WASM — for testing'
      : 'this browser has no 64-bit WASM support — the 32-bit encoder is always used';
    this.maxDecSlider.value = String(s.maxDecodeRes);
    this.maxDecVal.textContent = s.maxDecodeRes >= MAX_DECODE_RES_UNLIMITED ? 'unlimited' : `${s.maxDecodeRes}K`;
  }
}
