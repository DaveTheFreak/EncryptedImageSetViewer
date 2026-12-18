/**
 * Export Set view: drop (or pick) a .jxlp package, enter its password, then
 * every image in the set is downloaded individually — either in the format
 * stored inside the set (bit-exact, whatever codec that is) or re-encoded
 * as a lossless compressed 8-bit PNG. The set's encrypted thumbnail is shown
 * once the set is unlocked.
 */
import type { WorkerPool } from './worker-pool.js';
import type { PackageView } from './state.js';
import { promptPassword, toast } from './password-dialog.js';

export interface ExportSetViewDeps {
  worker: WorkerPool;
  isActive: () => boolean;
  onBack: () => void;
}

export class ExportSetView {
  readonly root: HTMLDivElement;
  private deps: ExportSetViewDeps;
  private dropZone: HTMLDivElement;
  private fileInput: HTMLInputElement;
  private statusEl: HTMLDivElement;
  private exportBtn: HTMLButtonElement;
  private formatSel: HTMLSelectElement;
  private thumbBox: HTMLDivElement;
  private thumbCanvas: HTMLCanvasElement;
  private busy = false;
  private sources: { id: string; fileName: string; names: string[]; fileNames?: string[] }[] = [];
  private setInfo = '';

  constructor(deps: ExportSetViewDeps) {
    this.deps = deps;
    this.root = document.createElement('div');
    this.root.className = 'view hidden';
    this.root.id = 'view-export';
    this.root.innerHTML = `
      <header class="topbar">
        <button id="back-btn" class="btn">&larr; Back</button>
        <div class="topbar-title">Export Set</div>
      </header>
      <div class="encrypt-body">
        <p class="hint info-text">How it works: drop a .jxlp set below (or it is loaded automatically from the Packages list via right-click → Export). After the password prompt, every image in the set is downloaded individually — in the stored format or as a lossless PNG, chosen below. The set itself is not modified.</p>
        <div id="drop-zone" tabindex="0">
          <p>Drop a .jxlp package here or click to pick</p>
          <p class="hint">Every image inside can be exported individually</p>
          <input id="export-file-input" type="file" accept=".jxlp" class="hidden" />
        </div>
        <div id="export-thumb-box" class="hidden">
          <canvas id="export-thumb-canvas"></canvas>
          <span class="hint">Set thumbnail</span>
        </div>
        <div class="export-options">
          <label for="export-format">Image Type
            <select id="export-format" class="btn small">
              <option value="source" selected>Same as Source (bit-exact)</option>
              <option value="png">PNG (lossless)</option>
            </select>
          </label>
        </div>
        <div class="export-row">
          <button id="export-set-btn" class="btn primary hidden">Export</button>
          <div id="export-set-status"></div>
        </div>
      </div>`;

    this.dropZone = this.root.querySelector('#drop-zone') as HTMLDivElement;
    this.fileInput = this.root.querySelector('#export-file-input') as HTMLInputElement;
    this.statusEl = this.root.querySelector('#export-set-status') as HTMLDivElement;
    this.exportBtn = this.root.querySelector('#export-set-btn') as HTMLButtonElement;
    this.formatSel = this.root.querySelector('#export-format') as HTMLSelectElement;
    this.thumbBox = this.root.querySelector('#export-thumb-box') as HTMLDivElement;
    this.thumbCanvas = this.root.querySelector('#export-thumb-canvas') as HTMLCanvasElement;
    this.exportBtn.addEventListener('click', () => void this.doExport());

    (this.root.querySelector('#back-btn') as HTMLButtonElement).addEventListener('click', () => this.deps.onBack());
    this.dropZone.addEventListener('click', () => this.fileInput.click());
    this.dropZone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') this.fileInput.click();
    });
    this.fileInput.addEventListener('change', () => {
      if (this.fileInput.files?.length) void this.handleFile(this.fileInput.files[0]);
      this.fileInput.value = '';
    });
    this.dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      this.dropZone.classList.add('drag');
    });
    this.dropZone.addEventListener('dragleave', () => this.dropZone.classList.remove('drag'));
    this.dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      this.dropZone.classList.remove('drag');
      const file = e.dataTransfer?.files?.[0];
      if (file) void this.handleFile(file);
    });
  }

  /**
   * Auto-load an already-open set from the main view (right-click > Export):
   * no file drop, no password prompt — the package is already unlocked in
   * the store worker.
   */
  loadPackage(pkg: PackageView): void {
    this.loadPackages([pkg]);
  }

  /** Auto-load already-open sets from the main view (right-click > Export on a multi-selection). */
  loadPackages(pkgs: PackageView[]): void {
    this.reset();
    this.sources = pkgs.map((p) => ({ id: p.id, fileName: p.fileName, names: p.names, fileNames: p.fileNames }));
    const total = this.sources.reduce((n, s) => n + s.names.length, 0);
    this.setInfo = this.sources.length === 1
      ? `${pkgs[0].fileName} (${pkgs[0].count} image${pkgs[0].count === 1 ? '' : 's'})`
      : `${this.sources.length} sets (${total} images)`;
    this.statusEl.textContent = `Set${this.sources.length === 1 ? '' : 's'} added: ${this.setInfo}. Press Export.`;
    this.exportBtn.classList.remove('hidden');
    void this.showThumbnail();
  }

  reset(): void {
    this.sources = [];
    this.setInfo = '';
    this.exportBtn.classList.add('hidden');
    this.statusEl.textContent = '';
    this.thumbBox.classList.add('hidden');
    this.formatSel.value = 'source';
  }

  /**
   * Decode and show the first set's encrypted thumbnail (v3/v2 packages).
   * Packages without a thumbnail slot (v1) or a failed decode just keep the
   * placeholder hidden — never an error surface.
   */
  private async showThumbnail(): Promise<void> {
    const src = this.sources[0];
    if (!src) return;
    try {
      const img = await this.deps.worker.getThumbnail(src.id);
      const ctx = this.thumbCanvas.getContext('2d');
      if (!ctx) return;
      this.thumbCanvas.width = img.width;
      this.thumbCanvas.height = img.height;
      ctx.putImageData(new ImageData(img.data as Uint8ClampedArray<ArrayBuffer>, img.width, img.height), 0, 0);
      this.thumbBox.classList.remove('hidden');
    } catch {
      this.thumbBox.classList.add('hidden');
    }
  }

  private async handleFile(file: File): Promise<void> {
    if (this.busy) return;
    if (!file.name.toLowerCase().endsWith('.jxlp')) {
      toast('Drop a .jxlp package');
      return;
    }
    this.busy = true;
    this.statusEl.textContent = `Reading ${file.name}…`;
    try {
      const raw = await file.arrayBuffer();
      const id = `export-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
      let count: number;
      try {
        const res = await this.deps.worker.importPackage(id, raw);
        count = res.count;
      } catch (err) {
        const e = err as Error & { code?: string };
        if (e.code === 'malformed') toast(`"${file.name}" is corrupt — malformed package`);
        else toast(`Could not read package: ${e.message}`);
        return;
      }

      // password loop: keep asking until it opens or the user cancels
      for (;;) {
        const pw = await promptPassword(`Password for "${file.name}"`);
        if (pw === null) return;
        try {
          const res = await this.deps.worker.tryPassword(id, new TextEncoder().encode(pw));
          this.sources = [{
            id,
            fileName: file.name,
            names: res.entries.map((e) => e.name),
            fileNames: res.entries.map((e) => e.fileName),
          }];
          void this.showThumbnail();
          break;
        } catch (err) {
          const e = err as Error & { code?: string };
          if (e.code === 'malformed') {
            toast('Malformed package');
            return;
          }
          toast('Wrong password, try again');
        }
      }

      this.setInfo = `${file.name} (${count} image${count === 1 ? '' : 's'})`;
      this.statusEl.textContent = `Set added: ${this.setInfo}. Press Export.`;
      this.exportBtn.classList.remove('hidden');
    } catch (err) {
      this.statusEl.textContent = `Could not add set: ${(err as Error).message}`;
    } finally {
      this.busy = false;
    }
  }

  /**
   * Export the added set(s): every image is downloaded individually, either
   * bit-exact in the stored format ("Same as Source" — currently JPEG XL,
   * decrypted only, never re-encoded) or decoded and re-encoded as a lossless
   * compressed 8-bit PNG.
   */
  private async doExport(): Promise<void> {
    if (this.busy || this.sources.length === 0) return;
    this.busy = true;
    this.exportBtn.disabled = true;
    const format = this.formatSel.value === 'png' ? 'png' : 'source';
    try {
      this.statusEl.textContent = `Exporting ${this.setInfo} as ${format === 'png' ? 'PNG' : 'original files'}…`;
      const total = this.sources.reduce((n, s) => n + s.names.length, 0);
      let done = 0;
      // stream one image at a time so huge sets never buffer all exports at once
      for (const src of this.sources) {
        const setBase = src.fileName.replace(/\.jxlp$/i, '').replace(/[\\/:*?"<>|]/g, '_');
        for (let i = 0; i < src.names.length; i++) {
          let buffer: ArrayBuffer;
          let fileName: string;
          let mime: string;
          if (format === 'png') {
            const res = await this.deps.worker.exportEntryPng(src.id, i, src.names[i]);
            buffer = res.buffer;
            const safeName = res.name.replace(/[\\/:*?"<>|]/g, '_');
            fileName = this.sources.length === 1 ? `${safeName}.png` : `${setBase}__${safeName}.png`;
            mime = 'image/png';
          } else {
            // stored format: decrypt only, download the original file name bit-exact
            const res = await this.deps.worker.decryptEntryStored(src.id, i);
            buffer = res.buffer;
            const orig = src.fileNames?.[i] ?? `${src.names[i]}.jxl`;
            const safeName = orig.replace(/[\\/:*?"<>|]/g, '_');
            fileName = this.sources.length === 1 ? safeName : `${setBase}__${safeName}`;
            mime = 'image/jxl';
          }
          const blob = new Blob([buffer], { type: mime });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = fileName;
          document.body.append(a);
          a.click();
          a.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 5000);
          done++;
          this.statusEl.textContent = `Exported ${done}/${total} files`;
        }
      }
      this.statusEl.textContent = `Done: ${total} file${total === 1 ? '' : 's'} downloaded (${format === 'png' ? 'lossless PNG' : 'bit-exact stored format'})`;
    } catch (err) {
      this.statusEl.textContent = `Export failed: ${(err as Error).message}`;
    } finally {
      this.busy = false;
      this.exportBtn.disabled = false;
    }
  }
}
