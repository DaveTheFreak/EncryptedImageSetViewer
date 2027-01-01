/**
 * Encrypt Images view: pick/drop images, reorder (drag on desktop, up/down
 * buttons on touch), choose JXL encoding settings, enter the password twice,
 * then encode all images to JPEG XL in memory, build the .jxlp package and
 * trigger a Blob download.
 */
import type { WorkerPool } from './worker-pool.js';
import { promptPasswordTwice, promptText, choiceDialog, toast } from './password-dialog.js';
import { progressOpen, progressSet, progressClose } from './progress-dialog.js';
import { MAX_ENCODE_PIXELS, has64BitEncoder, encodeScaleForPixels } from '../core/jxl.js';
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
  /** File modification time (ms epoch) for disk files; undefined for set entries — used by the Date sort. */
  date?: number;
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

/**
 * Edit Set + "Convert to JPEG XL": decide whether existing set entries must
 * be re-encoded or can be reused bit-exact.
 *  - not an edit, or mode != jxl, or the user ticked "re-encode all" → as-is
 *  - existing entries are all JXL → reuse them, only new files are encoded
 *  - existing entries include a non-JXL format AND new files are added →
 *    forced re-encode of everything (a set must stay single-format; only an
 *    all-JXL set can mix source formats, so everything must become JXL)
 *  - no new files (pure reorder/trim) → reuse as-is
 */
export function resolveReencodeAll(
  mode: string,
  isEdit: boolean,
  reEncodeAll: boolean,
  images: { file: File | null; entry?: { codec?: EntryCodec } }[],
): { reEncodeAll: boolean; forced: boolean } {
  if (!isEdit || mode !== 'jxl' || reEncodeAll) return { reEncodeAll, forced: false };
  const existing = images.filter((im) => im.entry);
  if (existing.length === 0) return { reEncodeAll: false, forced: false };
  const newFiles = images.filter((im) => !im.entry);
  const allJxl = existing.every((im) => (im.entry?.codec ?? 'jxl') === 'jxl');
  if (allJxl) return { reEncodeAll: false, forced: false };
  if (newFiles.length > 0) return { reEncodeAll: true, forced: true };
  return { reEncodeAll: false, forced: false };
}

export class EncryptView {
  readonly root: HTMLDivElement;
  private deps: EncryptViewDeps;
  private images: PendingImage[] = [];
  /** Image-list sort mode in Encrypt/Edit Set (persisted; Manual/Name/Date — no "Added" here). */
  private imgSortMode: 'manual' | 'name' | 'date' = 'manual';
  /** Snapshot of the image ids in Manual order, so switching Name/Date -> Manual restores it. Cleared with the list. */
  private manualOrder: number[] | null = null;
  /** Index into images[] used as the package thumbnail (default: first image). */
  private thumbIndex = 0;
  private listEl: HTMLUListElement;
  private dropZone: HTMLDivElement;
  private fileInput: HTMLInputElement;
  private exportBtn: HTMLButtonElement;
  private changePwBox: HTMLInputElement;
  private editPwRow: HTMLDivElement;
  private modeSel: HTMLSelectElement;
  private jxlOptions: HTMLDivElement;
  private losslessBox: HTMLInputElement;
  private qualityRow: HTMLLabelElement;
  private qualitySlider: HTMLInputElement;
  private effortRow: HTMLLabelElement;
  private effortSlider: HTMLInputElement;
  private effortVal: HTMLSpanElement;
  private reencodeRow: HTMLLabelElement;
  private reencodeBox: HTMLInputElement;
  private reencodeHint: HTMLParagraphElement;
  private reencodeForced = false;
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
          <select id="img-sort" class="btn small" title="Sort images">
            <option value="manual" selected>Manual</option>
            <option value="name">Name</option>
            <option value="date">Date</option>
          </select>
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
            <label class="setting" for="jxl-lossless" title="Lossless = bit-exact original quality, bigger files. Uncheck for lossy encoding with the Quality slider (1–99).">
              <input type="checkbox" id="jxl-lossless" checked />
              <span>Lossless</span>
            </label>
            <label class="setting hidden" id="jxl-quality-row" for="jxl-quality">
              <span>Quality</span>
              <input type="range" id="jxl-quality" min="1" max="99" value="90" />
              <span class="setting-val" id="jxl-quality-val">90</span>
            </label>
            <label class="setting" id="jxl-effort-row" for="jxl-effort" title="Effort = how hard the encoder tries (1–9): higher gives smaller files but takes longer — high values can take minutes or make the app unresponsive. The value shown during export is the one used. (Green = fast, yellow = slower, red = very slow.) The only automatic adjustment: without 64-bit JXL encoder support, images beyond ~20 megapixels are downscaled and a warning is shown below.">
              <span>Effort</span>
              <input type="range" id="jxl-effort" min="1" max="9" value="3" />
              <span class="setting-val effort-green" id="jxl-effort-val">3</span>
            </label>
            <label class="setting hidden" id="jxl-reencode-row" for="jxl-reencode" title="Off (default): images already in the set are kept bit-exact — only newly added images are encoded to JPEG XL. On: every image, including existing set images, is encoded again.">
              <input type="checkbox" id="jxl-reencode" />
              <span>Re-encode all</span>
            </label>
            <p class="hint hidden" id="jxl-reencode-hint">This set contains non-JPEG XL images and new files were added — to keep one file type per set, ALL images must be re-encoded to JPEG XL.</p>
          </div>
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
          <div id="export-status"></div>
        </div>
      </div>`;

    this.listEl = this.root.querySelector('#encrypt-list') as HTMLUListElement;
    this.dropZone = this.root.querySelector('#drop-zone') as HTMLDivElement;
    this.fileInput = this.root.querySelector('#encrypt-file-input') as HTMLInputElement;
    this.exportBtn = this.root.querySelector('#export-btn') as HTMLButtonElement;
    this.changePwBox = this.root.querySelector('#change-pw') as HTMLInputElement;
    this.editPwRow = this.root.querySelector('#edit-pw-row') as HTMLDivElement;
    this.modeSel = this.root.querySelector('#enc-mode') as HTMLSelectElement;
    this.jxlOptions = this.root.querySelector('#jxl-options') as HTMLDivElement;
    this.losslessBox = this.root.querySelector('#jxl-lossless') as HTMLInputElement;
    this.qualityRow = this.root.querySelector('#jxl-quality-row') as HTMLLabelElement;
    this.qualitySlider = this.root.querySelector('#jxl-quality') as HTMLInputElement;
    this.qualityVal = this.root.querySelector('#jxl-quality-val') as HTMLSpanElement;
    this.effortRow = this.root.querySelector('#jxl-effort-row') as HTMLLabelElement;
    this.effortSlider = this.root.querySelector('#jxl-effort') as HTMLInputElement;
    this.effortVal = this.root.querySelector('#jxl-effort-val') as HTMLSpanElement;
    this.reencodeRow = this.root.querySelector('#jxl-reencode-row') as HTMLLabelElement;
    this.reencodeBox = this.root.querySelector('#jxl-reencode') as HTMLInputElement;
    this.reencodeHint = this.root.querySelector('#jxl-reencode-hint') as HTMLParagraphElement;
    this.estEl = this.root.querySelector('#est-size') as HTMLDivElement;
    this.warnEl = this.root.querySelector('#est-warn') as HTMLDivElement;
    this.errEl = this.root.querySelector('#est-err') as HTMLDivElement;
    this.statusEl = this.root.querySelector('#export-status') as HTMLDivElement;

    // Lossless checked -> quality row hidden; unchecked -> slider sets the lossy quality
    this.losslessBox.addEventListener('change', () => {
      // lossless -> effort slider; lossy -> quality slider PLUS effort slider
      // (the encoder applies effort in lossy mode as well)
      this.qualityRow.classList.toggle('hidden', this.losslessBox.checked);
      this.qualitySlider.disabled = this.losslessBox.checked;
      this.updateEstimate();
    });
    this.qualitySlider.addEventListener('input', () => {
      this.qualityVal.textContent = this.qualitySlider.value;
      this.updateEstimate();
    });
    const syncEffort = () => {
      const v = Number(this.effortSlider.value);
      this.effortVal.textContent = String(v);
      // green 1-4: <=0.12x of effort-7 time (and the app caps big images to 3 anyway)
      // yellow 5-7: 0.2-1x of effort-7; red 8-9: 6x-25x — minutes on multi-MP photos
      this.effortVal.className = `setting-val ${v <= 4 ? 'effort-green' : v <= 7 ? 'effort-yellow' : 'effort-red'}`;
    };
    this.effortSlider.addEventListener('input', () => {
      syncEffort();
      this.updateEstimate();
    });
    syncEffort();
    this.modeSel.addEventListener('change', () => {
      this.jxlOptions.classList.toggle('hidden', this.modeSel.value !== 'jxl');
      this.updateEstimate();
      this.updateTypeError();
      this.updateReencode();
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
      this.manualOrder = null;
      this.thumbIndex = 0;
      this.renderList();
    });
    const imgSortEl = this.root.querySelector('#img-sort') as HTMLSelectElement;
    try {
      const saved = localStorage.getItem('jxlp-img-sort');
      if (saved === 'manual' || saved === 'name' || saved === 'date') this.imgSortMode = saved;
    } catch { /* ignore */ }
    imgSortEl.value = this.imgSortMode;
    imgSortEl.addEventListener('change', () => {
      const prev = this.imgSortMode;
      this.imgSortMode = imgSortEl.value === 'date' ? 'date' : imgSortEl.value === 'name' ? 'name' : 'manual';
      // leaving Manual: snapshot the current order so going back restores it
      if (prev === 'manual' && this.imgSortMode !== 'manual') {
        this.manualOrder = this.images.map((im) => im.id);
      }
      // switching TO Manual: restore the snapshot once (not on every later
      // add/remove — applyImageSort's manual branch must stay a no-op, or it
      // would undo manual reordering done after the restore)
      if (this.imgSortMode === 'manual' && this.manualOrder) {
        const rank = new Map(this.manualOrder.map((id, i) => [id, i]));
        const thumbId = this.images[this.thumbIndex]?.id;
        this.images.sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
        const ti = this.images.findIndex((im) => im.id === thumbId);
        this.thumbIndex = ti >= 0 ? ti : 0;
      }
      try {
        localStorage.setItem('jxlp-img-sort', this.imgSortMode);
      } catch { /* ignore */ }
      this.applyImageSort();
    });
    this.exportBtn.addEventListener('click', () => void this.export());
  }

  reset(): void {
    this.images = [];
    this.manualOrder = null;
    this.thumbIndex = 0;
    this.editSource = null;
    this.cancelRequested = false;
    this.changePwBox.checked = false;
    this.editPwRow.classList.add('hidden');
    this.modeSel.value = 'store';
    this.jxlOptions.classList.add('hidden');
    this.reencodeRow.classList.add('hidden');
    this.reencodeBox.checked = false;
    this.reencodeBox.disabled = false;
    this.reencodeForced = false;
    this.reencodeHint.classList.add('hidden');
    this.losslessBox.checked = true;
    this.qualityRow.classList.add('hidden');
    this.qualitySlider.value = '90';
    this.qualitySlider.disabled = true;
    this.qualityVal.textContent = '90';
    this.effortRow.classList.remove('hidden');
    this.effortSlider.value = '3';
    this.effortSlider.disabled = false;
    this.effortVal.textContent = '3';
    this.effortVal.className = 'setting-val effort-green';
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
      `How it works: the current ${src.count} images of "${src.fileName}" are listed below (marked "in set" — they are reused bit-exact, no re-encode). Drop or pick more images to append them, reorder with drag or ↑/↓, optionally sort by name, pick a thumbnail (★), then Export .jxlp to download the updated package (the set's password is reused automatically — tick the option below to set a new one). Mode defaults to "Save in place" so existing images are kept bit-exact; switch to "Convert to JPEG XL": only newly added images are encoded (existing JXL images stay untouched unless you tick Re-encode all), and mixing file types is then allowed since all new images become JXL. To change the file on disk, use Refresh/Import on the downloaded file.`;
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
      this.images.push({ id: nextId++, fileName: file.name, size: file.size, file, date: file.lastModified });
    }
    // newly dropped/picked images are sorted automatically per the selected mode
    this.applyImageSort();
  }

  /** Sort the image list by the selected mode, keeping the thumbnail on the same image. */
  private applyImageSort(): void {
    const thumbId = this.images[this.thumbIndex]?.id;
    if (this.imgSortMode === 'date') {
      this.images.sort((a, b) => ((a.date ?? 0) - (b.date ?? 0)) || a.fileName.localeCompare(b.fileName, undefined, { numeric: true }));
    } else if (this.imgSortMode === 'name') {
      this.images.sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }));
    } // 'manual': keep the current (drag/arrow) order — no sorting here; the
      // snapshot is applied once in the sort-mode change handler
    const ti = this.images.findIndex((im) => im.id === thumbId);
    this.thumbIndex = ti >= 0 ? ti : 0;
    this.renderList();
  }

  /**
   * Mixed file types are only a problem with "Save in place" (one set = one
   * file type). Then the inline error banner is shown and Export .jxlp is
   * greyed out; in "Convert to JPEG XL" mode everything becomes JXL, so the
   * banner is hidden and the button stays usable.
   */
  /**
   * Edit Set + "Convert to JPEG XL": show the "Re-encode all" checkbox and
   * force it on when the set holds non-JXL entries and new files were added
   * (only an all-JXL set can mix source formats).
   */
  private updateReencode(): void {
    const isEditJxl = this.editSource !== null && this.modeSel.value === 'jxl';
    this.reencodeRow.classList.toggle('hidden', !isEditJxl);
    if (!isEditJxl) {
      this.reencodeHint.classList.add('hidden');
      return;
    }
    const { forced } = resolveReencodeAll(this.modeSel.value, true, this.reencodeBox.checked, this.images);
    if (forced) {
      this.reencodeForced = true;
      this.reencodeBox.checked = true;
      this.reencodeBox.disabled = true;
      this.reencodeHint.classList.remove('hidden');
    } else {
      // un-force: release the checkbox and clear the auto-set tick
      if (this.reencodeForced) this.reencodeBox.checked = false;
      this.reencodeForced = false;
      this.reencodeBox.disabled = false;
      this.reencodeHint.classList.add('hidden');
    }
  }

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

  /**
   * The ONE "Convert to JPEG XL" encode path — used identically by Encrypt Set
   * (new files) and Edit Set (entries decrypted from the open set); only the
   * source bytes differ, and those are resolved by the caller. Predicts the
   * effort from the file header, then shows the ACTUAL effort the worker used
   * (the worker caps effort for large images and fits the time budget itself).
   * The stored entry is named .jxl so the file ending matches the stored codec.
   */
  private async encodeToJxl(
    im: (typeof this.images)[number],
    base: string,
    srcRaw: ArrayBuffer,
    options: { lossless: boolean; quality: number; effort: number },
    step: number,
  ): Promise<{ name: string; fileName: string; codec: EntryCodec; data: Uint8Array }> {
    const lossless = options.lossless;
    const quality = options.quality;
    // the slider effort is used and shown as-is — no auto-picking (the only
    // automatic adjustment left is the 64/32-bit pixel-budget downscale)
    progressSet(step, this.images.length, `Encoding ${step}/${this.images.length}: ${im.fileName} (effort ${options.effort}${lossless ? ', lossless' : `, quality ${quality}`})`);
    const { buffer, downscaledTo, lossy } = await this.deps.worker.encodeSource(im.fileName, srcRaw, options);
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
    return { name: base, fileName: `${base}.jxl`, codec: 'jxl', data: new Uint8Array(buffer) };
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
    this.updateReencode();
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
    // Progress pop-up with an X in the top right — same cancel flow as the
    // import pop-up: while the confirm question is open the export loop pauses;
    // "Yes" cancels the whole export, "No" resumes it.
    const askingState = { asking: false };
    const pauseWaiters: Array<() => void> = [];
    const waitWhilePaused = (): Promise<void> =>
      new Promise((resolve) => {
        if (!askingState.asking || this.cancelRequested) resolve();
        else pauseWaiters.push(resolve);
      });
    progressOpen(`Exporting ${safeFileName}.jxlp…`, () => {
      if (askingState.asking) return;
      askingState.asking = true;
      void (async () => {
        const choice = await choiceDialog('Cancel export?', 'Are you sure you want to cancel?', ['Yes', 'No'], false);
        askingState.asking = false;
        for (const w of pauseWaiters.splice(0)) w(); // wake the paused loop
        if (choice !== 0) return; // "No" / Escape / backdrop — back to the progress pop-up, export resumes
        this.cancelRequested = true;
        progressSet(this.images.length, this.images.length, 'Cancelling…');
      })();
    });
    try {
      const mode: EstimateMode = this.modeSel.value === 'jxl' ? 'jxl' : 'store';
      // Edit Set: unless "re-encode all" is on (or forced), existing entries
      // that are already JXL are reused bit-exact — only new files are encoded
      const { reEncodeAll } = resolveReencodeAll(this.modeSel.value, this.editSource !== null, this.reencodeBox.checked, this.images);
      const lossless = this.losslessBox.checked;
      const quality = Number(this.qualitySlider.value);
      const options = {
        lossless,
        quality, // used when lossy; the rare last-resort fallback for oversized lossless images
        effort: Number(this.effortSlider.value), // slider sets the MAX; the worker caps it per image (size + time budget)
      };
      const encoded: { name: string; fileName: string; codec: EntryCodec; data: Uint8Array }[] = [];
      const total = this.images.length;
      for (let i = 0; i < total; i++) {
        if (this.cancelRequested) {
          this.statusEl.textContent = 'Export cancelled';
          return;
        }
        await waitWhilePaused(); // freeze while the cancel question is open
        if (this.cancelRequested) {
          this.statusEl.textContent = 'Export cancelled';
          return;
        }
        const im = this.images[i];
        const base = im.fileName.replace(/\.[^.]+$/, '');
        // source bytes + name: existing set entries come from the open package,
        // newly added files from disk
        let srcRaw: ArrayBuffer;
        if (im.entry) {
          if (mode === 'store') {
            // "Save in place": reuse the stored bytes bit-exact (no re-encode, codec preserved)
            progressSet(i + 1, total, `Reusing ${i + 1}/${total}: ${im.fileName}`);
            const { buffer, codec } = await this.deps.worker.decryptEntryStored(im.entry.packageId, im.entry.index);
            encoded.push({ name: base, fileName: im.fileName, codec, data: new Uint8Array(buffer) });
            continue;
          }
          // "Convert to JPEG XL" in Edit Set: an entry that is ALREADY JXL is
          // reused bit-exact unless "re-encode all" is on — no decode, no re-encode
          if (!reEncodeAll && im.entry.codec === 'jxl') {
            progressSet(i + 1, total, `Reusing ${i + 1}/${total}: ${im.fileName} (already JXL)`);
            const { buffer, codec } = await this.deps.worker.decryptEntryStored(im.entry.packageId, im.entry.index);
            encoded.push({ name: base, fileName: im.fileName, codec, data: new Uint8Array(buffer) });
            continue;
          }
          // otherwise re-encode the stored entry, exactly like a newly added
          // file in Encrypt Set
          progressSet(i + 1, total, `Decrypting ${i + 1}/${total}: ${im.fileName}`);
          ({ buffer: srcRaw } = await this.deps.worker.decryptEntryStored(im.entry.packageId, im.entry.index));
        } else if (mode === 'store') {
          // save in place: store the original file bytes untouched
          progressSet(i + 1, total, `Storing ${i + 1}/${total}: ${im.fileName} (no conversion)`);
          const raw = await im.file!.arrayBuffer();
          encoded.push({ name: base, fileName: im.file!.name, codec: codecFromFileName(im.file!.name), data: new Uint8Array(raw) });
          continue;
        } else {
          srcRaw = await im.file!.arrayBuffer();
        }
        // the ONE JXL encode path — Encrypt Set (files from disk) and Edit Set
        // (entries decrypted from the open set) both go through encodeToJxl
        encoded.push(await this.encodeToJxl(im, base, srcRaw, options, i + 1));
      }
      if (this.cancelRequested) {
        this.statusEl.textContent = 'Export cancelled';
        return;
      }
      // thumbnail: chosen image (default first), downscaled to 720p in the worker
      const thumbIm = this.images[Math.min(this.thumbIndex, this.images.length - 1)];
      progressSet(total, total, `Encoding thumbnail (${thumbIm.fileName})…`);
      let thumbBuf: ArrayBuffer;
      if (thumbIm.entry) {
        const { buffer } = await this.deps.worker.decryptEntryStored(thumbIm.entry.packageId, thumbIm.entry.index);
        ({ buffer: thumbBuf } = await this.deps.worker.encodeThumbnail(thumbIm.fileName, buffer));
      } else {
        const thumbRaw = await thumbIm.file!.arrayBuffer();
        ({ buffer: thumbBuf } = await this.deps.worker.encodeThumbnail(thumbIm.fileName, thumbRaw));
      }

      progressSet(total, total, 'Building package…');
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
      progressClose();
      this.busy = false;
      this.cancelRequested = false;
      this.exportBtn.disabled = false;
      if (pwBytes) pwBytes.fill(0);
      }
  }
}
