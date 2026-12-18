/**
 * Settings view (File > Settings) — a full window like Encrypt/Export Set.
 * Two persisted toggles:
 *  - Enable WebGPU: off -> Canvas2D rendering (applied live by the main view)
 *  - Enable Browser Encoding: off -> JXL decode via WASM in all workers
 * Features that the startup probe found unavailable are greyed out.
 */
import type { WorkerPool } from './worker-pool.js';
import { getAppSettings, updateAppSettings, getFeatureAvailability } from './app-settings.js';
import { setNativeJxlEnabled as setNativeJxlEnabledMain } from '../core/jxl.js';
import { toast } from './password-dialog.js';
import { perfLog } from './perflog.js';

export interface SettingsViewDeps {
  worker: WorkerPool;
  isActive: () => boolean;
  onBack: () => void;
  /** Called when the WebGPU toggle changes — the main view swaps the renderer live. */
  onWebGpuChanged: () => void;
}

export class SettingsView {
  readonly root: HTMLDivElement;
  private deps: SettingsViewDeps;
  private gpuBox: HTMLInputElement;
  private gpuRow: HTMLLabelElement;
  private bdecBox: HTMLInputElement;
  private bdecRow: HTMLLabelElement;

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
        <div class="settings-rows">
          <label class="setting-row settings-row" id="set-webgpu-row" title="off = Canvas2D rendering">
            <input type="checkbox" id="set-webgpu" />
            <span>Enable WebGPU</span>
          </label>
          <label class="setting-row settings-row" id="set-browserdecode-row" title="off = decode JXL via WASM instead of the browser's native decoder">
            <input type="checkbox" id="set-browserdecode" />
            <span>Enable Browser Encoding</span>
          </label>
        </div>
      </div>`;

    (this.root.querySelector('#back-btn') as HTMLButtonElement).addEventListener('click', () => this.deps.onBack());
    this.gpuBox = this.root.querySelector('#set-webgpu') as HTMLInputElement;
    this.gpuRow = this.root.querySelector('#set-webgpu-row') as HTMLLabelElement;
    this.bdecBox = this.root.querySelector('#set-browserdecode') as HTMLInputElement;
    this.bdecRow = this.root.querySelector('#set-browserdecode-row') as HTMLLabelElement;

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
  }
}
