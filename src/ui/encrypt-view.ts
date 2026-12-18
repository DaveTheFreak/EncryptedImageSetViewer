/**
 * Encrypt Images view: pick/drop images, reorder (drag on desktop, up/down
 * buttons on touch), choose JXL encoding settings, enter the password twice,
 * then encode all images to JPEG XL in memory, build the .jxlp package and
 * trigger a Blob download.
 */
import type { WorkerPool } from './worker-pool.js';
import { promptPasswordTwice, promptText, toast } from './password-dialog.js';
import { pickEffortForTimeBudget, ENCODE_TIME_BUDGET_SEC, MAX_ENCODE_PIXELS, has64BitEncoder, encodeScaleForPixels } from '../core/jxl.js';
import { imageDimensionsFromBytes } from '../core/imagedims.js';
import { codecFromFileName, type EntryCodec } from '../core/package.js';
import { acceptedFormatsHint, formatForFileName } from '../core/formats.js';
import { estimatePackageBytes, formatBytes, isPhotoFileName, type EstimateItem, type EstimateMode } from '../core/estimate.js';

export interface EditSource {
  packageId: string;
  fileName: string;
  count: number;
  names: string[];
  fileNames?: string[];
  codecs?: string[];
  byteLengths?: number[];
  /** Entry index the stored thumbnail was made from (from the savegame). */
  thumbIndex?: number;
}

export interface EncryptViewDeps {
  worker: WorkerPool;
  isActive: () => boolean;
  onBack: () => void;
  /** Session password that opened the edited package (reused automatically), if any. */
  getEditPassword?: (packageId: string) => Uint8Array | null;
  /** After a successful export: remember the chosen thumbnail index for this package's fingerprint. */
  onPackageExported?: (buffer: ArrayBuffer, thumbIndex: number, fileName: string) => void;
}

interface PendingImage {
  id: number;
  fileName: string;
  size: number;
  /** New image picked from disk. Null for entries already inside the edited set. */
  file: File | null;
  /** Display name (entries keep their original display name). */
  displayName?: string;
  /** Existing package entry (its stored bytes are reused bit-exact on export). */
  entry?: { packageId: string; index: number; byteLength?: number; codec?: EntryCodec };
  /** Dimensions sniffed from the file header (for the size estimate); null = unknown/not yet read. */
  dims?: { width: number; height: number } | null;
}

let nextId = 1;

/**
 * Accepted source formats come from the central format registry — exactly
 * the formats the app can decode (JPEG XL, HEIC/HEIF, AVIF, JPEG, PNG).
 * Matched by extension (MIME types are unreliable, e.g. .jxl).
 */
const ACCEPTED_HINT = acceptedFormatsHint();

function isAcceptedImage(name: string): boolean {
  return formatForFileName(name)?.accepted ?? false;
}

export class EncryptView {
  readonly root: HTMLDivElement;
  private deps: EncryptViewDeps;
  private images: PendingImage[] = [];
  /** Index into images[] used as the package thumbnail (default: first image). */
  private thumbIndex = 0;
  private listEl: HTMLUListElement;
  private dropZone: HTMLDivElement;
  private fileInput: HTMLInputElement;
  private exportBtn: HTMLButtonElement;
  private cancelBtn: HTMLButtonElement;
  private changePwBox: HTMLInputElement;
  private editPwRow: HTMLDivElement;
  private modeSel: HTMLSelectElement;
  private jxlOptions: HTMLDivElement;
  private losslessBox: HTMLInputElement;
  private qualityRow: HTMLLabelElement;
  private qualitySlider: HTMLInputElement;
  private qualityVal: HTMLSpanElement;
  private estEl: HTMLDivElement;
  private warnEl: HTMLDivElement;
  private errEl: HTMLDivElement;
  private statusEl: HTMLDivElement;
  private busy = false;
  private cancelRequested = false;
  /** Bumped on every estimate-triggering change; stale async estimates bail out. */
  private estimateSeq = 0;
  /** Set when the view was opened via "Edit Set" on an existing package. */
  private editSource: EditSource | null = null;

  constructor(deps: EncryptViewDeps) {
    this.deps = deps;
    this.root = document.createElement('div');
    this.root.className = 'view hidden';
    this.root.id = 'view-encrypt';
    this.root.innerHTML = `
      <header class="topbar">
        <button id="back-btn" class="btn">&larr; Back</button>
        <div class="topbar-title">Encrypt Set</div>
      </header>
      <div class="encrypt-body">
        <p class="hint info-text" id="encrypt-info"></p>
        <div id="drop-zone" tabindex="0">
          <p>Drop images here or click to pick — one file type per set when saving in place (mix with "Convert to JPEG XL")</p>
          <p class="hint">Supported: ${ACCEPTED_HINT} — stored as-is or converted to JPEG XL</p>
          <input id="encrypt-file-input" type="file" multiple accept=".png,.jpg,.jpeg,.avif,.heic,.heif,.jxl" class="hidden" />
        </div>
        <div class="list-toolbar">
          <span id="list-count"></span>
          <span id="thumb-label" class="hint"></span>
          <button id="sort-name-btn" class="btn small">Sort by Name</button>
          <button id="clear-btn" class="btn small">Clear selection</button>
        </div>
        <ul id="encrypt-list"></ul>
        <div class="settings" id="encrypt-options">
          <label class="setting" for="enc-mode">Mode
            <select id="enc-mode" class="btn small">
              <option value="store" selected>Save in place (no conversion)</option>
              <option value="jxl">Convert to JPEG XL</option>
            </select>
          </label>
          <div id="jxl-options">
            <label class="setting" for="jxl-lossless">
              <input type="checkbox" id="jxl-lossless" checked />
              <span>Lossless</span>
            </label>
            <label class="setting hidden" id="jxl-quality-row" for="jxl-quality">
              <span>Quality</span>
              <input type="range" id="jxl-quality" min="1" max="100" value="90" />
              <span class="setting-val" id="jxl-quality-val">90</span>
            </label>
          </div>
          <p class="hint">When converting, effort is chosen automatically per image to keep encoding around 5 seconds on this machine (the effort used is shown during export). Full resolution is kept when this browser supports the 64-bit JXL encoder; otherwise images beyond ~20 megapixels are downscaled (the 32-bit encoder's 2 GB memory limit) and a warning is shown below.</p>
        </div>
        <div id="est-size" class="hint"></div>
        <div id="est-warn" class="est-warn hidden"></div>
        <div id="est-err" class="est-warn hidden"></div>
        <div id="edit-pw-row" class="settings hidden">
          <label class="setting" for="change-pw">
            <input type="checkbox" id="change-pw" />
            <span>Change the set&rsquo;s password on export (otherwise the current password is reused)</span>
          </label>
        </div>
        <div class="export-row">
          <button id="export-btn" class="btn primary">Export .jxlp</button>
          <button id="cancel-export-btn" class="btn hidden">Cancel</button>
          <div id="export-status"></div>
        </div>
      </div>`;

    this.listEl = this.root.querySelector('#encrypt-list') as HTMLUListElement;
    this.dropZone = this.root.querySelector('#drop-zone') as HTMLDivElement;
    this.fileInput = this.root.querySelector('#encrypt-file-input') as HTMLInputElement;
    this.exportBtn = this.root.querySelector('#export-btn') as HTMLButtonElement;
    this.cancelBtn = this.root.querySelector('#cancel-export-btn') as HTMLButtonElement;
    this.changePwBox = this.root.querySelector('#change-pw') as HTMLInputElement;
    this.editPwRow = this.root.querySelector('#edit-pw-row') as HTMLDivElement;
    this.modeSel = this.root.querySelector('#enc-mode') as HTMLSelectElement;
    this.jxlOptions = this.root.querySelector('#jxl-options') as HTMLDivElement;
    this.losslessBox = this.root.querySelector('#jxl-lossless') as HTMLInputElement;
    this.qualityRow = this.root.querySelector('#jxl-quality-row') as HTMLLabelElement;
    this.qualitySlider = this.root.querySelector('#jxl-quality') as HTMLInputElement;
    this.qualityVal = this.root.querySelector('#jxl-quality-val') as HTMLSpanElement;
    this.estEl = this.root.querySelector('#est-size') as HTMLDivElement;
    this.warnEl = this.root.querySelector('#est-warn') as HTMLDivElement;
    this.errEl = this.root.querySelector('#est-err') as HTMLDivElement;
    this.statusEl = this.root.querySelector('#export-status') as HTMLDivElement;

    this.cancelBtn.addEventListener('click', () => {
      this.cancelRequested = true;
    });
    // Lossless checked -> quality row hidden; unchecked -> slider sets the lossy quality
    this.losslessBox.addEventListener('change', () => {
      this.qualityRow.classList.toggle('hidden', this.losslessBox.checked);
      this.qualitySlider.disabled = this.losslessBox.checked;
      this.updateEstimate();
    });
    this.qualitySlider.addEventListener('input', () => {
      this.qualityVal.textContent = this.qualitySlider.value;
      this.updateEstimate();
    });
    this.modeSel.addEventListener('change', () => {
      this.jxlOptions.classList.toggle('hidden', this.modeSel.value !== 'jxl');
      this.updateEstimate();
      this.updateTypeError();
    });

    (this.root.querySelector('#back-btn') as HTMLButtonElement).addEventListener('click', () => this.deps.onBack());

    this.dropZone.addEventListener('click', () => this.fileInput.click());
    this.dropZone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') this.fileInput.click();
    });
    this.fileInput.addEventListener('change', () => {
      if (this.fileInput.files) this.addFiles(Array.from(this.fileInput.files));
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
      if (e.dataTransfer?.files) this.addFiles(Array.from(e.dataTransfer.files));
    });

    (this.root.querySelector('#clear-btn') as HTMLButtonElement).addEventListener('click', () => {
      this.images = [];
      this.thumbIndex = 0;
      this.renderList();
    });
    (this.root.querySelector('#sort-name-btn') as HTMLButtonElement).addEventListener('click', () => {
      // keep the thumbnail pointing at the same image
      const thumbId = this.images[this.thumbIndex]?.id;
      this.images.sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }));
      const ti = this.images.findIndex((im) => im.id === thumbId);
      this.thumbIndex = ti >= 0 ? ti : 0;
      this.renderList();
    });
    this.exportBtn.addEventListener('click', () => void this.export());
  }

  reset(): void {
    this.images = [];
    this.thumbIndex = 0;
    this.editSource = null;
    this.cancelRequested = false;
    this.changePwBox.checked = false;
    this.editPwRow.classList.add('hidden');
    this.cancelBtn.classList.add('hidden');
    this.modeSel.value = 'store';
    this.jxlOptions.classList.add('hidden');
    this.losslessBox.checked = true;
    this.qualityRow.classList.add('hidden');
    this.qualitySlider.value = '90';
    this.qualitySlider.disabled = true;
    this.qualityVal.textContent = '90';
    this.estEl.textContent = '';
    this.warnEl.textContent = '';
    this.warnEl.classList.add('hidden');
    this.errEl.textContent = '';
    this.errEl.classList.add('hidden');
    (this.root.querySelector('.topbar-title') as HTMLDivElement).textContent = 'Encrypt Set';
    (this.root.querySelector('#encrypt-info') as HTMLParagraphElement).textContent =
      'How it works: drop or pick images below, reorder them (drag or ↑/↓ — order = package order), pick a thumbnail (★), then Export .jxlp. You will be asked for a file name and a password (twice). "Save in place" (the default) stores the original files untouched — one set then holds a single file type; mixed types are only possible with "Convert to JPEG XL" (lossless or a chosen quality), where every image becomes JXL. All in memory; the encrypted .jxlp downloads. Nothing is written to disk except the download.';
    this.renderList();
    this.statusEl.textContent = '';
  }

  /** Open the view pre-filled with the current images of an existing open set. */
  openForEdit(src: EditSource): void {
    this.reset();
    this.editSource = src;
    this.images = src.names.map((n, i) => ({
      id: nextId++,
      fileName: (src.fileNames?.[i] ?? n),
      displayName: n,
      size: 0,
      file: null,
      entry: { packageId: src.packageId, index: i, byteLength: src.byteLengths?.[i], codec: (src.codecs?.[i] ?? 'jxl') as EntryCodec },
    }));
    this.thumbIndex = Math.min(src.thumbIndex ?? 0, Math.max(0, src.names.length - 1));
    this.changePwBox.checked = false;
    this.editPwRow.classList.remove('hidden');
    // Both New and Edit Set default to "Save in place" — existing entries are
    // reused bit-exact and nothing is re-encoded unless the user switches the mode
    this.modeSel.value = 'store';
    this.jxlOptions.classList.add('hidden');
    (this.root.querySelector('.topbar-title') as HTMLDivElement).textContent = `Edit Set — ${src.fileName}`;
    (this.root.querySelector('#encrypt-info') as HTMLParagraphElement).textContent =
      `How it works: the current ${src.count} images of "${src.fileName}" are listed below (marked "in set" — they are reused bit-exact, no re-encode). Drop or pick more images to append them, reorder with drag or ↑/↓, optionally sort by name, pick a thumbnail (★), then Export .jxlp to download the updated package (the set's password is reused automatically — tick the option below to set a new one). Mode defaults to "Save in place" so existing images are kept bit-exact; switch to "Convert to JPEG XL" to re-encode everything (this also allows mixing file types, since all become JXL). To change the file on disk, use Refresh/Import on the downloaded file.`;
    this.renderList();
  }

  private addFiles(files: File[]): void {
    // Files are always added to the list; if the result mixes file types while
    // "Save in place" is selected, updateTypeError() shows the inline error and
    // greys out the export button. In "Convert to JPEG XL" mode mixing is fine —
    // everything becomes JXL.
    for (const file of files) {
      if (!isAcceptedImage(file.name)) {
        toast(`"${file.name}" is not a supported format — use ${ACCEPTED_HINT}`, 4000);
        continue;
      }
      this.images.push({ id: nextId++, fileName: file.name, size: file.size, file });
    }
    this.renderList();
  }

  /**
   * Mixed file types are only a problem with "Save in place" (one set = one
   * file type). Then the inline error banner is shown and Export .jxlp is
   * greyed out; in "Convert to JPEG XL" mode everything becomes JXL, so the
   * banner is hidden and the button stays usable.
   */
  private updateTypeError(): void {
    const codecs = [...new Set(this.images.map((im) => (im.entry?.codec ?? codecFromFileName(im.fileName))))];
    const mixed = this.modeSel.value !== 'jxl' && codecs.length > 1;
    if (mixed) {
      this.errEl.textContent = `Mixed file types (${codecs.map((c) => c.toUpperCase()).join(', ')}) — not allowed with "Save in place". Remove the other file types, or choose "Convert to JPEG XL": then every image is stored as JXL regardless of its original format.`;
      this.errEl.classList.remove('hidden');
      this.exportBtn.disabled = true;
    } else {
      this.errEl.textContent = '';
      this.errEl.classList.add('hidden');
      if (!this.busy) this.exportBtn.disabled = false;
    }
  }

  /** Sniff pixel dimensions from the file header (first 64 KB, plus last 64 KB for AVIF/HEIC whose meta box sits at the end). */
  private async sniffDims(file: File): Promise<{ width: number; height: number } | null> {
    try {
      if (file.size < 24) return null;
      const head = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
      let dims = imageDimensionsFromBytes(head);
      if (!dims && file.size > 65536) {
        const tail = new Uint8Array(await file.slice(file.size - 65536).arrayBuffer());
        dims = imageDimensionsFromBytes(head, tail);
      }
      return dims;
    } catch {
      return null;
    }
  }

  /** Recompute the "Estimated Size" line from the current list + chosen mode/quality. */
  private updateEstimate(): void {
    const seq = ++this.estimateSeq;
    void (async () => {
      const items: EstimateItem[] = [];
      for (const im of this.images) {
        if (im.entry) {
          items.push({
            fileSize: im.entry.byteLength ?? 0,
            photo: im.entry.codec === 'jxl' || isPhotoFileName(im.fileName),
            isStoredEntry: true,
          });
        } else if (im.file) {
          if (im.dims === undefined) im.dims = await this.sniffDims(im.file);
          if (seq !== this.estimateSeq) return; // list changed meanwhile
          items.push({
            fileSize: im.file.size,
            width: im.dims?.width,
            height: im.dims?.height,
            photo: isPhotoFileName(im.fileName),
          });
        }
      }
      const mode: EstimateMode = this.modeSel.value === 'jxl' ? 'jxl' : 'store';
      const bytes = estimatePackageBytes(items, mode, this.losslessBox.checked, Number(this.qualitySlider.value));
      let warning = '';
      // 32-bit fallback active: tell the user when an image exceeds the cap,
      // with its actual vs. downscaled resolution (largest image decides)
      if (mode === 'jxl' && !has64BitEncoder()) {
        let largest: { width: number; height: number } | null = null;
        for (const it of items) {
          if (it.width && it.height && (!largest || it.width * it.height > largest.width * largest.height)) {
            largest = { width: it.width, height: it.height };
          }
        }
        if (largest && largest.width * largest.height > MAX_ENCODE_PIXELS) {
          const s = encodeScaleForPixels(largest.width, largest.height);
          const dw = Math.floor(largest.width * s), dh = Math.floor(largest.height * s);
          warning = `Downscale warning: the 64-bit JXL encoder is not active (unsupported in this browser or disabled in Settings), so the largest image (${largest.width}x${largest.height}, ${((largest.width * largest.height) / 1e6).toFixed(1)} MP) will be downscaled to ${dw}x${dh} (~${(MAX_ENCODE_PIXELS / 1e6).toFixed(0)} MP cap). Choose "Save in place" to keep the full resolution.`;
        }
      }
      this.estEl.textContent = this.images.length
        ? `Estimated Size: ${formatBytes(bytes)} (${this.images.length} image${this.images.length === 1 ? '' : 's'}, ${mode === 'store' ? 'stored as-is' : this.losslessBox.checked ? 'lossless JXL' : `JXL quality ${this.qualitySlider.value}`})`
        : '';
      this.warnEl.textContent = warning;
      this.warnEl.classList.toggle('hidden', !warning);
    })();
  }

  /** Re-evaluate encoder-dependent hints (called when the 64-bit encoder setting changes in Settings). */
  refreshEncoderHints(): void {
    this.updateEstimate();
  }

  private move(id: number, delta: number): void {
    const i = this.images.findIndex((im) => im.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= this.images.length) return;
    const [item] = this.images.splice(i, 1);
    this.images.splice(j, 0, item);
    this.renderList();
  }

  private remove(id: number): void {
    const idx = this.images.findIndex((im) => im.id === id);
    this.images = this.images.filter((im) => im.id !== id);
    if (idx >= 0 && this.thumbIndex >= this.images.length) this.thumbIndex = Math.max(0, this.images.length - 1);
    if (idx >= 0 && idx < this.thumbIndex) this.thumbIndex--;
    this.renderList();
  }

  private renderList(): void {
    this.listEl.innerHTML = '';
    const countEl = this.root.querySelector('#list-count') as HTMLSpanElement;
    countEl.textContent = `${this.images.length} image${this.images.length === 1 ? '' : 's'} selected`;
    const thumbLabel = this.root.querySelector('#thumb-label') as HTMLSpanElement;
    const thumb = this.images[Math.min(this.thumbIndex, this.images.length - 1)];
    thumbLabel.textContent = this.images.length ? `Thumbnail: ${thumb.fileName}` : '';
    this.images.forEach((im, position) => {
      const li = document.createElement('li');
      li.className = 'enc-item';
      li.draggable = true;
      li.dataset.id = String(im.id);

      const handle = document.createElement('span');
      handle.className = 'drag-handle';
      handle.textContent = '≡';

      const name = document.createElement('span');
      name.className = 'enc-name';
      // always the original file name (with extension) — in Edit Set the
      // display name alone would hide the format
      name.textContent = `${position + 1}. ${im.fileName}`;
      name.title = im.fileName;

      const size = document.createElement('span');
      size.className = 'enc-size';
      size.textContent = im.entry ? 'in set' : `${(im.size / 1024).toFixed(1)} KB`;

      const controls = document.createElement('span');
      controls.className = 'enc-controls';
      const up = document.createElement('button');
      up.className = 'btn small';
      up.textContent = '↑';
      up.title = 'Move up';
      up.addEventListener('click', () => this.move(im.id, -1));
      const down = document.createElement('button');
      down.className = 'btn small';
      down.textContent = '↓';
      down.title = 'Move down';
      down.addEventListener('click', () => this.move(im.id, 1));
      const del = document.createElement('button');
      del.className = 'btn small';
      del.textContent = '✕';
      del.title = 'Remove';
      del.addEventListener('click', () => this.remove(im.id));
      const thumbBtn = document.createElement('button');
      thumbBtn.className = 'btn small thumb-btn' + (position === this.thumbIndex ? ' active' : '');
      thumbBtn.textContent = position === this.thumbIndex ? '★' : '☆';
      thumbBtn.title = 'Use as package thumbnail (720p)';
      thumbBtn.addEventListener('click', () => {
        this.thumbIndex = position;
        this.renderList();
      });
      controls.append(up, down, del, thumbBtn);

      li.append(handle, name, size, controls);

      // desktop drag reorder
      li.addEventListener('dragstart', (e) => {
        e.dataTransfer!.setData('text/plain', String(im.id));
        e.dataTransfer!.effectAllowed = 'move';
      });
      li.addEventListener('dragover', (e) => {
        e.preventDefault();
        li.classList.add('drag-over');
      });
      li.addEventListener('dragleave', () => li.classList.remove('drag-over'));
      li.addEventListener('drop', (e) => {
        e.preventDefault();
        li.classList.remove('drag-over');
        const draggedId = Number(e.dataTransfer!.getData('text/plain'));
        const from = this.images.findIndex((x) => x.id === draggedId);
        const to = this.images.findIndex((x) => x.id === im.id);
        if (from >= 0 && to >= 0 && from !== to) {
          const [item] = this.images.splice(from, 1);
          this.images.splice(to, 0, item);
          this.renderList();
        }
      });

      this.listEl.append(li);
    });
    this.updateEstimate();
    this.updateTypeError();
  }

  private async export(): Promise<void> {
    if (this.busy) return;
    if (this.images.length === 0) {
      toast('Add at least one image');
      return;
    }
    // safety net: in "Save in place" mode one set = one file type; in JXL mode
    // everything is converted, so mixing is allowed there. (The export button
    // is already greyed out in this case — this is just a guard.)
    if (this.modeSel.value !== 'jxl') {
      const codecs = new Set(this.images.map((im) => (im.entry?.codec ?? codecFromFileName(im.fileName))));
      if (codecs.size > 1) {
        this.updateTypeError();
        return;
      }
    }
    // In Edit Set the package is already open in memory: reuse its password
    // automatically unless "change password" is checked (only prompt when no
    // session password is available). The password stays bytes end-to-end —
    // it is never round-tripped through a JS string.
    let safeFileName: string;
    {
      const firstBase = this.images[0].fileName.replace(/\.[^.]+$/, '');
      const fileName = await promptText('File name for the .jxlp package', firstBase);
      if (fileName === null) return;
      safeFileName = fileName.replace(/[\\/:*?"<>|]/g, '_');
    }
    const changePw = this.editSource !== null && this.changePwBox.checked;
    let pwBytes: Uint8Array | null = null;
    if (this.editSource && !changePw) {
      // getEditPassword already returns a fresh copy we own
      pwBytes = this.deps.getEditPassword?.(this.editSource.packageId) ?? null;
    }
    if (pwBytes === null) {
      const pw = await promptPasswordTwice(changePw ? 'New password for this set' : 'Package password', 'Lock');
      if (pw === null) return;
      pwBytes = new TextEncoder().encode(pw);
    }

    this.busy = true;
    this.cancelRequested = false;
    this.exportBtn.disabled = true;
    this.cancelBtn.classList.remove('hidden');
    try {
      const mode: EstimateMode = this.modeSel.value === 'jxl' ? 'jxl' : 'store';
      const lossless = this.losslessBox.checked;
      const quality = Number(this.qualitySlider.value);
      const options = {
        lossless,
        quality, // used when lossy; the rare last-resort fallback for oversized lossless images
        effort: 9, // max effort; the worker picks the actual effort per image to fit the time budget
      };
      if (mode === 'jxl') {
        this.statusEl.textContent = 'Calibrating encoder…';
      }
      const cal = mode === 'jxl' ? await this.deps.worker.calibrate() : { mpPerSecAtEffort7: 0, seconds: 0 };
      const encoded: { name: string; fileName: string; codec: EntryCodec; data: Uint8Array }[] = [];
      for (let i = 0; i < this.images.length; i++) {
        if (this.cancelRequested) {
          this.statusEl.textContent = 'Export cancelled';
          return;
        }
        const im = this.images[i];
        const base = im.fileName.replace(/\.[^.]+$/, '');
        if (im.entry) {
          // existing set image: reuse its stored bytes bit-exact (no re-encode, codec preserved)
          this.statusEl.textContent = `Reusing ${i + 1}/${this.images.length}: ${im.fileName}`;
          const { buffer, codec } = await this.deps.worker.decryptEntryStored(im.entry.packageId, im.entry.index);
          encoded.push({ name: base, fileName: im.fileName, codec, data: new Uint8Array(buffer) });
          continue;
        }
        if (mode === 'store') {
          // save in place: store the original file bytes untouched
          this.statusEl.textContent = `Storing ${i + 1}/${this.images.length}: ${im.fileName} (no conversion)`;
          const raw = await im.file!.arrayBuffer();
          encoded.push({ name: base, fileName: im.file!.name, codec: codecFromFileName(im.file!.name), data: new Uint8Array(raw) });
          continue;
        }
        // convert to JPEG XL; predict the effort the worker will pick, from the
        // file header (no decode needed), at the pixel count actually encoded
        // (the worker applies the MAX_ENCODE_PIXELS budget itself).
        // AVIF/HEIC may keep their meta box at the END of the file, so when
        // the head yields nothing, also scan the last 64 KB.
        let header: { width: number; height: number } | null = im.dims ?? null;
        if (!header) {
          header = await this.sniffDims(im.file!);
          im.dims = header;
        }
        let effEffort = options.effort;
        if (header) {
          const budget = has64BitEncoder() ? Number.MAX_SAFE_INTEGER : MAX_ENCODE_PIXELS;
          const px = Math.min(header.width * header.height, budget);
          effEffort = pickEffortForTimeBudget(px, cal.mpPerSecAtEffort7, ENCODE_TIME_BUDGET_SEC, options.effort);
        }
        this.statusEl.textContent = `Encoding ${i + 1}/${this.images.length}: ${im.fileName} (effort ${effEffort}${lossless ? ', lossless' : `, quality ${quality}`})`;
        const raw = await im.file!.arrayBuffer();
        const { buffer, downscaledTo, lossy } = await this.deps.worker.encodeSource(im.fileName, raw, options);
        if (downscaledTo) {
          toast(`${im.fileName} downscaled to ${downscaledTo.width}x${downscaledTo.height} (large image${lossless ? ', still lossless' : ''})`);
        }
        if (lossy) {
          toast(`${im.fileName} was encoded LOSSY (last resort for an oversized image) — no longer bit-exact`, 6000);
        }
        // stored as JXL, so the entry is NAMED .jxl (not the original extension):
        // everywhere the set is shown or exported, the file-type ending matches
        // what is actually stored. Old sets keep their original names — readers
        // just take the stored string.
        encoded.push({ name: base, fileName: `${base}.jxl`, codec: 'jxl', data: new Uint8Array(buffer) });
      }
      if (this.cancelRequested) {
        this.statusEl.textContent = 'Export cancelled';
        return;
      }
      // thumbnail: chosen image (default first), downscaled to 720p in the worker
      const thumbIm = this.images[Math.min(this.thumbIndex, this.images.length - 1)];
      this.statusEl.textContent = `Encoding thumbnail (${thumbIm.fileName})…`;
      let thumbBuf: ArrayBuffer;
      if (thumbIm.entry) {
        const { buffer } = await this.deps.worker.decryptEntryStored(thumbIm.entry.packageId, thumbIm.entry.index);
        ({ buffer: thumbBuf } = await this.deps.worker.encodeThumbnail(thumbIm.fileName, buffer));
      } else {
        const thumbRaw = await thumbIm.file!.arrayBuffer();
        ({ buffer: thumbBuf } = await this.deps.worker.encodeThumbnail(thumbIm.fileName, thumbRaw));
      }

      this.statusEl.textContent = 'Building package…';
      const { buffer } = await this.deps.worker.buildPackage(encoded, pwBytes, thumbBuf);
      pwBytes.fill(0);
      pwBytes = null;
      this.deps.onPackageExported?.(buffer, Math.min(this.thumbIndex, this.images.length - 1), safeFileName);

      {
        const blob = new Blob([buffer], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${safeFileName}.jxlp`;
        document.body.append(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 5000);
        this.statusEl.textContent = `Exported ${safeFileName}.jxlp (${(buffer.byteLength / 1024).toFixed(1)} KB)`;
      }
    } catch (err) {
      this.statusEl.textContent = `Export failed: ${(err as Error).message}`;
    } finally {
      this.busy = false;
      this.cancelRequested = false;
      this.exportBtn.disabled = false;
      this.cancelBtn.classList.add('hidden');
      if (pwBytes) pwBytes.fill(0);
      }
  }
}
