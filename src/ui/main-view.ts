/**
 * Main view: left column = file-overview of imported packages, right area =
 * GPU/canvas viewer. Plain HTML/CSS chrome; only the image is GPU-rendered.
 */
import type { WorkerPool } from './worker-pool.js';
import type { ImageResult } from './worker-client.js';
import type { PackageView, ViewerSelection, FolderView } from './state.js';
import { createRenderer, createCanvas2DRenderer, getEffectSettings, updateEffectSettings, setEffectSettings, revertEffectSettings, DEFAULT_EFFECT_SETTINGS, getLastGpuInitError, type Renderer, type RenderEffects, type EffectSettings } from './renderer.js';
import { probeNativeJxlDecode } from '../core/jxl.js';
import { isWebGpuEnabled } from './app-settings.js';
import { toast } from './password-dialog.js';
import { perfLog } from './perflog.js';

export interface MainViewDeps {
  worker: WorkerPool;
  packages: PackageView[];
  /** Folders in the packages list (live array, mutated by main.ts). */
  folders: FolderView[];
  /** packageId -> folderId, or null when the set is not in a folder. */
  folderOfPkg: (pkgId: string) => string | null;
  onCreateFolder: () => void;
  onDeleteFolder: (folder: FolderView) => void;
  onToggleFolder: (folder: FolderView) => void;
  onAssignFolder: (pkgId: string, folderId: string | null) => void;
  isActive: () => boolean;
  onOpenFiles: () => void;
  onImportFolder: () => void;
  onEncrypt: () => void;
  onExport: () => void;
  onSettings: () => void;
  onEditSet: (pkg: PackageView) => void;
  onSelectPackage: (pkg: PackageView) => void;
  onImageShown?: (pkgId: string, index: number) => void;
  /** Called when an image is shown while "Current image as Thumbnail" is on — persists the encrypted thumb. */
  onCurrentThumbSave?: (pkgId: string, index: number) => void;
  /** Called when the "Current image as Thumbnail" checkbox is toggled. */
  onThumbModeChanged?: (enabled: boolean) => void;
  onUnlockPackage: (pkg: PackageView) => void;
  onRemovePackage: (pkg: PackageView) => void;
  onRefreshPackage: (pkg: PackageView) => void;
  onExportPackages: (pkgs: PackageView[]) => void;
}

export class MainView {
  readonly root: HTMLDivElement;
  private deps: MainViewDeps;
  private renderer: Renderer | null = null;
  private canvas: HTMLCanvasElement;
  private listEl: HTMLUListElement;
  private nameEl: HTMLDivElement;
  private counterEl: HTMLDivElement;
  private overviewEl: HTMLElement;
  private viewerEl: HTMLElement;
  private menuEl: HTMLDivElement;
  private selection: ViewerSelection | null = null;
  private swipeStart: { x: number; y: number; t: number } | null = null;
  private lastTap = 0;
  private prevBtn: HTMLButtonElement;
  private nextBtn: HTMLButtonElement;
  private prevSetBtn: HTMLButtonElement;
  private nextSetBtn: HTMLButtonElement;
  private ctxMenu: HTMLDivElement;
  /** Multi-select state (Explorer-style): ordered ids, first selected is displayed. */
  private selectedIds: string[] = [];
  private lastClickedId: string | null = null;
  /**
   * Decoded-image cache (memory only, wiped on exit). Byte-budgeted LRU:
   * Map insertion order is the LRU order (every hit re-inserts at the tail),
   * so eviction is O(1) — evict from the front until the new entry fits.
   * The cached object keeps the image's identity stable (no copies), which is
   * what makes the renderer's texture/bake caches keyed by image object hit.
   */
  private imageCache = new Map<string, { img: ImageResult; bytes: number }>();
  private cacheBytes = 0;
  /**
   * In-flight decodes by cache key. The foreground (showImage) and the
   * background prefetch share one promise per image: navigating to an image
   * that is already being decoded joins that decode instead of queueing a
   * duplicate behind it (which used to double the wait on every unlucky hop).
   */
  private inflightDecodes = new Map<string, Promise<ImageResult>>();

  /** Last viewed image index per package, so re-selecting a set restores position. */
  private lastIndexByPackage = new Map<string, number>();


  /** Post-effect toggles: fx1 = CA (on), fx2 = vignette (off), fx3 = de-banding (on). */
  private fx: RenderEffects = { chromaticAberration: false, vignette: false, deband: false };
  private fxCaBtn: HTMLButtonElement;
  private fxVigBtn: HTMLButtonElement;
  private fxDbBtn: HTMLButtonElement;
  private currentImage: { pkg: PackageView; index: number; img: { width: number; height: number; data: Uint8ClampedArray } } | null = null;

  /**
   * Ruleset 2: 25% of system RAM for stored (decoded) images, clamped to
   * [384 MB, 4 GB], minus a store reserve = sum of imported package file
   * sizes + 500 MB (the store worker holds all ciphertext in memory).
   * navigator.deviceMemory is capped at 8 GB by browsers -> fallback 8.
   */
  private get cacheBudget(): number {
    const nav = navigator as Navigator & { deviceMemory?: number };
    const ramGB = typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 ? nav.deviceMemory : 8;
    const mb = 1024 * 1024;
    const base = ramGB * 0.25 * 1024 * mb;
    const storeReserve = this.deps.packages.reduce((s, p) => s + (p.size ?? 0), 0) + 500 * mb;
    return Math.min(Math.max(base - storeReserve, 384 * mb), 4 * 1024 * mb);
  }

  constructor(deps: MainViewDeps) {
    this.deps = deps;
    this.root = document.createElement('div');
    this.root.className = 'view';
    this.root.id = 'view-main';
    this.root.innerHTML = `
      <header class="topbar">
        <div class="menu-wrap">
          <button id="files-btn" class="btn">File &#9662;</button>
          <div id="files-menu" class="menu hidden">
            <div class="menu-item has-sub">Import &#9656;
              <div class="menu submenu">
                <button class="menu-item" data-act="import-set">Import Set</button>
                <button class="menu-item" data-act="import-folder">Import Folder</button>
              </div>
            </div>
            <button class="menu-item" data-act="encrypt">Encrypt Set</button>
            <button class="menu-item" data-act="export">Export Set</button>
            <button class="menu-item" data-act="settings">Settings</button>
          </div>
        </div>
        <div class="topbar-title">Encrypted Image Set Viewer</div>
      </header>
      <div class="main-body">
        <aside id="file-overview">
          <div class="overview-head">
            <span>Packages/Sets</span>
            <span class="overview-head-btns">
              <select id="pkg-sort" class="btn small" title="Sort packages/sets">
                <option value="added">Added</option>
                <option value="name">Name</option>
                <option value="date">Date</option>
              </select>
              <button id="pkg-sort-dir" class="btn small" title="Sort order (ascending/descending)">&#9650;</button>
              <button id="new-folder-btn" class="btn small" title="Create a folder — or drag & drop a folder with .jxlp sets into the window">+ Folder</button>
              <button id="overview-toggle" class="btn small" title="Collapse">&#9776;</button>
            </span>
          </div>
          <div class="overview-sub">
            <label class="thumb-current-label" title="Show the currently viewed image of each set as its thumbnail (instead of the set's stored thumbnail)">
              <input type="checkbox" id="pkg-thumb-current" />
              <span>Dynamic Thumbnails</span>
            </label>
          </div>
          <ul id="package-list"></ul>
          <div id="pkg-context-menu" class="menu hidden">
            <button class="menu-item" data-ctx="refresh">Refresh</button>
            <button class="menu-item" data-ctx="edit">Edit</button>
            <button class="menu-item" data-ctx="export">Export</button>
            <button class="menu-item" data-ctx="remove">Remove</button>
          </div>
        </aside>
        <div id="overview-splitter" title="Drag to resize the Packages/Sets panel"></div>
        <section id="viewer">
          <canvas id="view-canvas"></canvas>
          <div id="viewer-hud">
            <div id="img-name"></div>
            <div id="img-counter"></div>
          </div>
          <div id="viewer-controls">
            <button id="prev-set-btn" class="btn" title="Previous set (Up arrow)">&#9650;</button>
            <button id="prev-btn" class="btn" title="Previous (Left arrow)">&#10094;</button>
            <button id="fullscreen-btn" class="btn" title="Fullscreen (F)">&#9974;</button>
            <button id="shortcuts-btn" class="btn" title="Keyboard shortcuts (?)">?</button>
            <button id="next-btn" class="btn" title="Next (Right arrow)">&#10095;</button>
            <button id="next-set-btn" class="btn" title="Next set (Down arrow)">&#9660;</button>
          </div>
          <div id="shortcut-overlay" class="hidden">
            <div class="shortcut-box">
              <div class="fx-popup-title">Keyboard &amp; mouse shortcuts</div>
              <table>
                <tr><td>&#8592; / &#8594;</td><td>previous / next image</td></tr>
                <tr><td>&#8593; / &#8595;</td><td>previous / next set</td></tr>
                <tr><td>F</td><td>fullscreen on/off</td></tr>
                <tr><td>?</td><td>this shortcut list</td></tr>
                <tr><td>Esc</td><td>close dialogs</td></tr>
                <tr><td>swipe left/right</td><td>previous / next image (touch)</td></tr>
                <tr><td>double-tap</td><td>fullscreen (touch)</td></tr>
                <tr><td>Ctrl/Shift+click</td><td>multi-select sets in the list</td></tr>
                <tr><td>right-click fx button</td><td>effect settings</td></tr>
              </table>
              <button id="shortcut-close" class="btn primary">Close</button>
            </div>
          </div>
          <div id="fx-controls">
            <button id="fx-ca-btn" class="btn fx active" title="Chromatic Aberrations (right-click: settings)">fx1</button>
            <button id="fx-vig-btn" class="btn fx" title="Vignetting (right-click: settings)">fx2</button>
            <button id="fx-db-btn" class="btn fx" title="De-Banding (right-click: settings)">fx3</button>
          </div>
          <div id="fx-settings-popup" class="hidden">
            <div class="fx-popup-title" id="fx-popup-title"></div>
            <div id="fx-popup-fields"></div>
            <div class="export-row" style="margin-top:10px">
              <button id="fx-popup-save" class="btn primary">Save</button>
              <button id="fx-popup-reset" class="btn">Reset</button>
              <button id="fx-popup-cancel" class="btn">Cancel</button>
            </div>
          </div>
        </section>
      </div>`;

    this.canvas = this.root.querySelector('#view-canvas') as HTMLCanvasElement;
    this.prevBtn = this.root.querySelector('#prev-btn') as HTMLButtonElement;
    this.nextBtn = this.root.querySelector('#next-btn') as HTMLButtonElement;
    this.prevSetBtn = this.root.querySelector('#prev-set-btn') as HTMLButtonElement;
    this.nextSetBtn = this.root.querySelector('#next-set-btn') as HTMLButtonElement;
    this.listEl = this.root.querySelector('#package-list') as HTMLUListElement;
    this.nameEl = this.root.querySelector('#img-name') as HTMLDivElement;
    this.counterEl = this.root.querySelector('#img-counter') as HTMLDivElement;
    this.overviewEl = this.root.querySelector('#file-overview') as HTMLElement;
    this.viewerEl = this.root.querySelector('#viewer') as HTMLElement;
    this.menuEl = this.root.querySelector('#files-menu') as HTMLDivElement;
    this.fxCaBtn = this.root.querySelector('#fx-ca-btn') as HTMLButtonElement;
    this.fxVigBtn = this.root.querySelector('#fx-vig-btn') as HTMLButtonElement;
    this.fxDbBtn = this.root.querySelector('#fx-db-btn') as HTMLButtonElement;
    this.ctxMenu = this.root.querySelector('#pkg-context-menu') as HTMLDivElement;

    this.loadFxToggles();
    this.syncFxButtons();
    void this.initRenderer();
    this.wireMenu();
    this.wireNavigation();
    this.wireEffects();
    this.wireInteractionPause();
    this.renderPackageList();
    // test/debug hook: is the interaction-pause window currently active?
    (window as unknown as { __userActive: () => boolean }).__userActive = () => this.userActive;
  }

  /**
   * Any user interaction (key, click, wheel, touch) pauses ALL background work
   * (backfill decodes, prewarm bakes) so every worker is free for the
   * foreground. Callback-driven, not a fixed window: if the interaction needs a
   * decode, background work resumes the moment that decode finishes; otherwise
   * after a short 50 ms pause. A 10 s cap is the safety net.
   */
  private bgPaused = false;
  private bgResumeTimer: ReturnType<typeof setTimeout> | null = null;
  private get userActive(): boolean {
    return this.bgPaused;
  }
  private pauseBackgroundFor(ms: number): void {
    this.bgPaused = true;
    perfLog('interact', {});
    if (this.bgResumeTimer) clearTimeout(this.bgResumeTimer);
    this.bgResumeTimer = setTimeout(() => this.resumeBackground(), ms);
  }
  private resumeBackground(): void {
    this.bgPaused = false;
    if (this.bgResumeTimer) {
      clearTimeout(this.bgResumeTimer);
      this.bgResumeTimer = null;
    }
    if (this.deps.isActive()) {
      perfLog('prefetch-resume', {});
      this.prefetchAllOpen();
    }
  }
  private wireInteractionPause(): void {
    const bump = () => this.pauseBackgroundFor(50);
    window.addEventListener('keydown', bump, { passive: true });
    window.addEventListener('pointerdown', bump, { passive: true });
    window.addEventListener('wheel', bump, { passive: true });
    window.addEventListener('touchstart', bump, { passive: true });
  }

  private async initRenderer(): Promise<void> {
    this.renderer = await createRenderer(this.canvas, (err) => this.rendererFallbackTo2d(err));
    this.renderer.clear();
    // WebGPU deliberately disabled in Settings: show an INFO toast on startup
    // (not the "failed" error), with the JXL decoder line
    if (this.renderer.kind === 'canvas2d' && !isWebGpuEnabled()) {
      void probeNativeJxlDecode().then((native) => {
        toast(
          `2D rendering (WebGPU disabled in Settings)\nJXL decoding: ${native ? 'native browser decoder (fast)' : 'WASM fallback (slower)'}`,
          6000,
        );
      });
    } else if (this.renderer.kind === 'canvas2d') {
      // WebGPU was allowed but init failed: surface the exact reason at startup
      // instead of failing silently (full details remain in the perf log)
      toast(`WebGPU init failed — using 2D rendering\n${getLastGpuInitError() ?? 'no adapter'}`, 8000);
    }
  }

  get rendererKind(): string {
    return this.renderer?.kind ?? 'initializing';
  }

  private wireMenu(): void {
    const btn = this.root.querySelector('#files-btn') as HTMLButtonElement;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.menuEl.classList.toggle('hidden');
    });
    document.addEventListener('click', () => this.menuEl.classList.add('hidden'));
    this.menuEl.querySelectorAll('.menu-item').forEach((item) => {
      item.addEventListener('click', () => {
        this.menuEl.classList.add('hidden');
        const act = (item as HTMLButtonElement).dataset.act;
        if (act === 'import-set') this.deps.onOpenFiles();
        else if (act === 'import-folder') this.deps.onImportFolder();
        else if (act === 'encrypt') this.deps.onEncrypt();
        else if (act === 'export') this.deps.onExport();
        else if (act === 'settings') this.deps.onSettings();
      });
    });
    (this.root.querySelector('#overview-toggle') as HTMLButtonElement).addEventListener('click', () => {
      this.overviewEl.classList.toggle('collapsed');
    });
    (this.root.querySelector('#new-folder-btn') as HTMLButtonElement).addEventListener('click', () => this.deps.onCreateFolder());
    // draggable splitter between the Packages/Sets panel and the viewer; width
    // persisted so the "+ Folder" button stays visible without scrolling
    {
      const splitter = this.root.querySelector('#overview-splitter') as HTMLDivElement;
      const bodyEl = this.root.querySelector('.main-body') as HTMLElement;
      const isMobile = (): boolean => window.matchMedia('(max-width: 720px)').matches;
      const applyW = (px: number): void => {
        if (isMobile()) return;
        const w = Math.min(640, Math.max(200, Math.round(px)));
        this.overviewEl.style.flexBasis = `${w}px`;
        try { localStorage.setItem('jxlp-overview-w', String(w)); } catch { /* ignore */ }
      };
      try {
        const savedW = Number(localStorage.getItem('jxlp-overview-w'));
        if (!isMobile() && savedW >= 200 && savedW <= 640) this.overviewEl.style.flexBasis = `${savedW}px`;
      } catch { /* ignore */ }
      splitter.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        splitter.classList.add('dragging');
        splitter.setPointerCapture(e.pointerId);
        const left = bodyEl.getBoundingClientRect().left;
        const onMove = (ev: PointerEvent): void => applyW(ev.clientX - left);
        const onUp = (): void => {
          splitter.classList.remove('dragging');
          splitter.removeEventListener('pointermove', onMove);
          splitter.removeEventListener('pointerup', onUp);
        };
        splitter.addEventListener('pointermove', onMove);
        splitter.addEventListener('pointerup', onUp);
      });
    }
    const sortEl = this.root.querySelector('#pkg-sort') as HTMLSelectElement;
    try {
      const saved = localStorage.getItem('jxlp-sort');
      if (saved === 'name' || saved === 'added' || saved === 'date') this.sortMode = saved;
    } catch { /* ignore */ }
    sortEl.value = this.sortMode;
    sortEl.addEventListener('change', () => {
      this.sortMode = sortEl.value === 'name' || sortEl.value === 'date' ? sortEl.value : 'added';
      try {
        localStorage.setItem('jxlp-sort', this.sortMode);
      } catch { /* ignore */ }
      this.renderPackageList();
    });
    const dirBtn = this.root.querySelector('#pkg-sort-dir') as HTMLButtonElement;
    try {
      const savedDir = localStorage.getItem('jxlp-sort-dir');
      if (savedDir === 'desc') this.sortDir = 'desc';
    } catch { /* ignore */ }
    const syncDirBtn = () => {
      dirBtn.textContent = this.sortDir === 'asc' ? '▲' : '▼';
      dirBtn.title = this.sortDir === 'asc' ? 'Sort order: ascending (click for descending)' : 'Sort order: descending (click for ascending)';
    };
    syncDirBtn();
    dirBtn.addEventListener('click', () => {
      this.sortDir = this.sortDir === 'asc' ? 'desc' : 'asc';
      try {
        localStorage.setItem('jxlp-sort-dir', this.sortDir);
      } catch { /* ignore */ }
      syncDirBtn();
      this.renderPackageList();
    });
    const thumbCurBox = this.root.querySelector('#pkg-thumb-current') as HTMLInputElement;
    try {
      this.thumbFromCurrent = localStorage.getItem('jxlp-thumb-current') === '1';
    } catch { /* ignore */ }
    thumbCurBox.checked = this.thumbFromCurrent;
    thumbCurBox.addEventListener('change', () => {
      this.thumbFromCurrent = thumbCurBox.checked;
      try {
        localStorage.setItem('jxlp-thumb-current', this.thumbFromCurrent ? '1' : '0');
      } catch { /* ignore */ }
      this.applyThumbMode();
      this.deps.onThumbModeChanged?.(this.thumbFromCurrent);
    });
  }

  private wireNavigation(): void {
    (this.root.querySelector('#prev-btn') as HTMLButtonElement).addEventListener('click', () => this.step(-1));
    (this.root.querySelector('#next-btn') as HTMLButtonElement).addEventListener('click', () => this.step(1));
    this.prevSetBtn.addEventListener('click', () => this.stepSet(-1));
    this.nextSetBtn.addEventListener('click', () => this.stepSet(1));
    (this.root.querySelector('#fullscreen-btn') as HTMLButtonElement).addEventListener('click', () => this.toggleFullscreen());
    const scBtn = this.root.querySelector('#shortcuts-btn') as HTMLButtonElement;
    const scOverlay = this.root.querySelector('#shortcut-overlay') as HTMLDivElement;
    scBtn.addEventListener('click', () => scOverlay.classList.toggle('hidden'));
    (this.root.querySelector('#shortcut-close') as HTMLButtonElement).addEventListener('click', () => scOverlay.classList.add('hidden'));
    scOverlay.addEventListener('click', (e) => { if (e.target === scOverlay) scOverlay.classList.add('hidden'); });

    window.addEventListener('keydown', (e) => {
      if (!this.deps.isActive()) return;
      // never hijack keys while typing (e.g. in the password prompt)
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (e.key === 'ArrowLeft') this.step(-1);
      else if (e.key === 'ArrowRight') this.step(1);
      else if (e.key === 'ArrowUp') this.stepSet(-1);
      else if (e.key === 'ArrowDown') this.stepSet(1);
      else if (e.key === 'f' || e.key === 'F') this.toggleFullscreen();
    });

    // touch: swipe left/right to navigate, double-tap for fullscreen
    this.viewerEl.addEventListener('touchstart', (e) => {
      const t = e.changedTouches[0];
      this.swipeStart = { x: t.clientX, y: t.clientY, t: Date.now() };
    }, { passive: true });
    this.viewerEl.addEventListener('touchend', (e) => {
      if (!this.swipeStart) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - this.swipeStart.x;
      const dy = t.clientY - this.swipeStart.y;
      const now = Date.now();
      if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy)) {
        if (now - this.lastTap < 300 && Math.abs(dx) < 24 && Math.abs(dy) < 24) {
          this.toggleFullscreen();
        }
        this.lastTap = now;
      } else if (now - this.swipeStart.t < 600) {
        this.step(dx < 0 ? 1 : -1);
      }
      this.swipeStart = null;
    }, { passive: true });
  }

  private wireEffects(): void {
    this.fxCaBtn.addEventListener('click', () => this.toggleFx('chromaticAberration'));
    this.fxVigBtn.addEventListener('click', () => this.toggleFx('vignette'));
    this.fxDbBtn.addEventListener('click', () => this.toggleFx('deband'));
    // right-click on an fx button opens its settings popup (left click still toggles)
    for (const [btn, which] of [[this.fxCaBtn, 'ca'], [this.fxVigBtn, 'vig'], [this.fxDbBtn, 'db']] as const) {
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        // some browsers/environments fire a synthetic click right after the
        // contextmenu; don't let it immediately close the popup again
        this.fxPopupJustOpened = true;
        this.openFxSettings(which, btn);
      });
    }
    this.wireContextMenu();
  }

  private fxPopup: HTMLDivElement | null = null;
  private fxPopupJustOpened = false;


  /** Right-click settings popup for one fx. Live preview on input; Apply persists. */
  private openFxSettings(which: 'ca' | 'vig' | 'db', anchor: HTMLButtonElement): void {
    this.fxPopup = this.root.querySelector('#fx-settings-popup') as HTMLDivElement;
    const s = getEffectSettings();
    const title = this.fxPopup.querySelector('#fx-popup-title') as HTMLDivElement;
    const fields = this.fxPopup.querySelector('#fx-popup-fields') as HTMLDivElement;
    type FieldDef = { key: keyof EffectSettings; label: string; min: number; max: number; step: number };
    const defs: Record<'ca' | 'vig' | 'db', FieldDef[]> = {
      ca: [
        { key: 'caIntensity', label: 'Aberration Intensity', min: 0, max: 1, step: 0.01 },
        { key: 'caCircle', label: 'Aberration Circle (sharp zone)', min: 0, max: 0.9, step: 0.01 },
      ],
      vig: [{ key: 'vigIntensity', label: 'Vignetting Intensity', min: 0, max: 1, step: 0.01 }],
      db: [
        { key: 'debandIntensity', label: 'De-Banding Intensity', min: 0, max: 1, step: 0.01 },
        { key: 'debandDarkness', label: 'De-Banding Darkness', min: 0.01, max: 1, step: 0.01 },
      ],
    };
    title.textContent = which === 'ca' ? 'fx1 — Chromatic Aberrations' : which === 'vig' ? 'fx2 — Vignetting' : 'fx3 — De-Banding';
    fields.innerHTML = '';
    const inputs: HTMLInputElement[] = [];
    // throttle live re-renders while dragging a slider (a full 5K re-bake per
    // input event is what made editing feel slow)
    let liveTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleLive = (): void => {
      if (liveTimer) clearTimeout(liveTimer);
      liveTimer = setTimeout(() => {
        liveTimer = null;
        const draft: Partial<EffectSettings> = {};
        for (const inp of inputs) draft[inp.dataset.key as keyof EffectSettings] = Number(inp.value);
        updateEffectSettings(draft);
        this.refreshEffects();
      }, 120);
    };
    for (const def of defs[which]) {
      const row = document.createElement('div');
      row.className = 'setting-row';
      const label = document.createElement('label');
      label.textContent = def.label;
      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(def.min);
      input.max = String(def.max);
      input.step = String(def.step);
      input.value = String(s[def.key]);
      input.dataset.key = def.key;
      // editable number field, synced with the slider both ways
      const val = document.createElement('input');
      val.type = 'number';
      val.className = 'setting-val';
      val.min = String(def.min);
      val.max = String(def.max);
      val.step = String(def.step);
      val.value = String(s[def.key]);
      val.dataset.key = def.key;
      input.addEventListener('input', () => {
        val.value = input.value;
        scheduleLive();
      });
      val.addEventListener('input', () => {
        const n = Number(val.value);
        if (Number.isFinite(n)) {
          input.value = String(Math.min(def.max, Math.max(def.min, n)));
          scheduleLive();
        }
      });
      row.append(label, input, val);
      fields.append(row);
      inputs.push(input);
    }
    // Save = persist the current draft to the savegame (localStorage) only
    (this.fxPopup.querySelector('#fx-popup-save') as HTMLButtonElement).onclick = () => {
      const draft: Partial<EffectSettings> = {};
      for (const inp of inputs) draft[inp.dataset.key as keyof EffectSettings] = Number(inp.value);
      setEffectSettings(draft);
      this.refreshEffects();
      this.hideFxSettings();
      toast('Settings saved');
    };
    // Reset = back to defaults in the popup (live-applied, not saved)
    (this.fxPopup.querySelector('#fx-popup-reset') as HTMLButtonElement).onclick = () => {
      for (const inp of inputs) {
        inp.value = String(DEFAULT_EFFECT_SETTINGS[inp.dataset.key as keyof EffectSettings]);
        inp.dispatchEvent(new Event('input', { bubbles: true })); // updates label + live preview
      }
    };
    // Cancel = discard unsaved changes, revert to the persisted (or default) settings
    (this.fxPopup.querySelector('#fx-popup-cancel') as HTMLButtonElement).onclick = () => {
      revertEffectSettings();
      this.refreshEffects();
      this.hideFxSettings();
    };
    // position above the fx buttons
    const r = anchor.getBoundingClientRect();
    this.fxPopup.style.left = `${Math.max(8, r.left)}px`;
    this.fxPopup.style.bottom = `${Math.max(8, window.innerHeight - r.top + 8)}px`;
    this.fxPopup.classList.remove('hidden');
  }

  private hideFxSettings(): void {
    const el = this.root.querySelector('#fx-settings-popup') as HTMLDivElement;
    if (el) el.classList.add('hidden');
  }

  /**
   * Apply the "Enable WebGPU" setting to the live renderer: turning it off swaps
   * to Canvas2D immediately; turning it on re-creates a WebGPU renderer (on a
   * fresh canvas — a 2D canvas can never provide a webgpu context). If WebGPU
   * init fails again, createRenderer falls back to 2D by itself.
   */
  async applyRendererPreference(): Promise<void> {
    const wantGpu = isWebGpuEnabled();
    const cur = this.renderer?.kind;
    if (!wantGpu && cur === 'webgpu') {
      this.rendererFallbackTo2d(undefined, true); // info toast, not an error
      return;
    }
    if (wantGpu && cur === 'canvas2d' && typeof navigator !== 'undefined' && 'gpu' in navigator && navigator.gpu) {
      this.renderer?.dispose();
      const fresh = document.createElement('canvas');
      fresh.id = this.canvas.id;
      fresh.className = this.canvas.className;
      this.canvas.replaceWith(fresh);
      this.canvas = fresh;
      this.renderer = await createRenderer(this.canvas, (err) => this.rendererFallbackTo2d(err));
      this.lastRendered = null; // force re-render on the new renderer
      this.renderCurrent();
      toast(this.renderer.kind === 'webgpu' ? 'WebGPU enabled' : 'WebGPU still unavailable — using 2D rendering');
    }
  }

  /** Right-click context menu on package list items: Remove / Export (applies to all selected). */
  private wireContextMenu(): void {
    this.listEl.addEventListener('contextmenu', (e) => {
      const li = (e.target as HTMLElement).closest('.pkg-item') as HTMLElement | null;
      if (!li) return;
      e.preventDefault();
      const pkg = this.deps.packages.find((p) => p.id === li.dataset.id);
      if (!pkg) return;
      // right-click on an unselected item collapses the selection to it;
      // right-click on a selected item keeps the multi-selection
      if (!this.selectedIds.includes(pkg.id)) {
        this.selectedIds = [pkg.id];
        this.lastClickedId = pkg.id;
        this.highlightSelection();
      }
      const targets = this.selectedIds.map((id) => this.deps.packages.find((p) => p.id === id)).filter((p): p is PackageView => !!p);
      const exportItem = this.ctxMenu.querySelector('[data-ctx="export"]') as HTMLButtonElement;
      const openTargets = targets.filter((p) => p.status === 'open');
      exportItem.disabled = openTargets.length === 0;
      exportItem.title = openTargets.length > 1
        ? `Export ${openTargets.length} sets`
        : openTargets.length === 1 ? 'Export this set' : 'Unlock a set first to export it';
      this.ctxMenu.style.left = `${Math.min(e.clientX, window.innerWidth - 150)}px`;
      this.ctxMenu.style.top = `${Math.min(e.clientY, window.innerHeight - 160)}px`;
      this.ctxMenu.classList.remove('hidden');
    });
    this.ctxMenu.querySelectorAll('.menu-item').forEach((item) => {
      item.addEventListener('click', () => {
        const act = (item as HTMLButtonElement).dataset.ctx;
        this.hideContextMenu();
        const targets = this.selectedIds.map((id) => this.deps.packages.find((p) => p.id === id)).filter((p): p is PackageView => !!p);
        if (targets.length === 0) return;
        if (act === 'refresh') {
          if (targets[0]) this.deps.onRefreshPackage(targets[0]);
        }
        else if (act === 'remove') for (const pkg of targets) this.deps.onRemovePackage(pkg);
        else if (act === 'export') {
          const open = targets.filter((p) => p.status === 'open');
          if (open.length > 0) this.deps.onExportPackages(open);
        } else if (act === 'edit') {
          // multiple selected: edit only the first one
          const firstOpen = targets.find((p) => p.status === 'open');
          if (firstOpen) this.deps.onEditSet(firstOpen);
          else toast('Unlock a set first to edit it');
        }
      });
    });
    document.addEventListener('click', (e) => {
      this.hideContextMenu();
      // keep the fx settings popup open while interacting with it, and ignore
      // the synthetic click that can follow the opening contextmenu
      if (this.fxPopupJustOpened) {
        this.fxPopupJustOpened = false;
        return;
      }
      if (!(e.target as HTMLElement).closest('#fx-settings-popup') && !(e.target as HTMLElement).closest('#fx-controls')) this.hideFxSettings();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this.hideContextMenu();
        this.hideFxSettings();
      }
    });
    window.addEventListener('blur', () => this.hideContextMenu());
  }

  private hideContextMenu(): void {
    this.ctxMenu.classList.add('hidden');
  }

  private static readonly FX_KEY = 'jxlp-fx-v1';
  /** Active fx toggles are part of the savegame (non-critical UI state). */
  private loadFxToggles(): void {
    try {
      const raw = localStorage.getItem(MainView.FX_KEY);
      if (!raw) return;
      const p = JSON.parse(raw) as Partial<RenderEffects>;
      this.fx = {
        chromaticAberration: p.chromaticAberration !== false,
        vignette: p.vignette === true,
        deband: p.deband === true,
      };
    } catch {
      /* corrupt -> defaults */
    }
  }
  private saveFxToggles(): void {
    try {
      localStorage.setItem(MainView.FX_KEY, JSON.stringify(this.fx));
    } catch {
      /* storage blocked: keep in-memory */
    }
  }
  private syncFxButtons(): void {
    this.fxCaBtn.classList.toggle('active', this.fx.chromaticAberration);
    this.fxVigBtn.classList.toggle('active', this.fx.vignette);
    this.fxDbBtn.classList.toggle('active', this.fx.deband === true);
  }

  private toggleFx(key: 'chromaticAberration' | 'vignette' | 'deband'): void {
    this.fx[key] = !this.fx[key];
    this.syncFxButtons();
    this.saveFxToggles();
    this.refreshEffects();
  }

  /** Re-render the current image (after fx toggle or settings change). */
  refreshEffects(): void {
    if (this.currentImage && this.renderer) {
      this.lastRendered = null; // force re-render even if only fx values changed
      this.renderCurrent();
    }
  }

  /** Decoded thumbnails per package (small; cleared on exit/removal). */
  private thumbCache = new Map<string, ImageResult>();
  private thumbInFlight = new Set<string>();
  /** Packages whose thumbnail failed (v1 package) — do not retry every render. */
  private thumbFailed = new Set<string>();
  /**
   * One persistent box-sized canvas per package, baked once from the decoded
   * 720p thumbnail and then only re-attached on list renders — never
   * re-rasterized. Keyed list rendering keeps list items (and this canvas)
   * alive across renders.
   */
  private thumbCanvasByPkg = new Map<string, HTMLCanvasElement>();

  /** Ensure the package has a thumb canvas (baked if the decode already finished). */
  private ensureThumbCanvas(pkg: PackageView): HTMLCanvasElement {
    let canvas = this.thumbCanvasByPkg.get(pkg.id);
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'pkg-thumb-canvas';
      this.thumbCanvasByPkg.set(pkg.id, canvas);
    }
    const decoded = this.thumbCache.get(pkg.id);
    if (decoded && canvas.parentElement && !canvas.dataset.baked) {
      this.drawThumb(canvas, decoded);
      canvas.dataset.baked = '1';
    }
    return canvas;
  }

  /** Fetch (once) and bake the encrypted thumbnail of an open package. */
  private async loadThumbnail(pkg: PackageView): Promise<void> {
    if (this.thumbCache.has(pkg.id) || this.thumbFailed.has(pkg.id)) return;
    if (this.thumbInFlight.has(pkg.id)) return;
    this.thumbInFlight.add(pkg.id);
    try {
      const img = await this.deps.worker.getThumbnail(pkg.id);
      this.thumbCache.set(pkg.id, img);
      const canvas = this.thumbCanvasByPkg.get(pkg.id);
      if (canvas && canvas.parentElement && !canvas.dataset.baked) {
        this.drawThumb(canvas, img);
        canvas.dataset.baked = '1';
      }
    } catch {
      /* no thumbnail (v1 package) or decode failed: keep placeholder */
      this.thumbFailed.add(pkg.id);
      this.thumbCanvasByPkg.get(pkg.id)?.remove();
    } finally {
      this.thumbInFlight.delete(pkg.id);
    }
  }

  /** Draw a thumbnail into its box canvas with cover-crop. */
  private drawThumb(canvas: HTMLCanvasElement, img: { width: number; height: number; data: Uint8ClampedArray }): void {
    const box = canvas.parentElement!;
    const bw = box.clientWidth || 240;
    const bh = box.clientHeight || 135;
    // Rasterize into the temp canvas FIRST: resizing the box canvas clears it,
    // so doing that before the tmp exists would blank the thumbnail whenever
    // the 2D context allocation fails (memory pressure).
    const tmp = document.createElement('canvas');
    tmp.width = img.width;
    tmp.height = img.height;
    const tctx = tmp.getContext('2d');
    if (!tctx) return;
    tctx.putImageData(new ImageData(img.data as Uint8ClampedArray<ArrayBuffer>, img.width, img.height), 0, 0);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    canvas.width = bw;
    canvas.height = bh;
    const scale = Math.max(bw / img.width, bh / img.height);
    const dw = img.width * scale;
    const dh = img.height * scale;
    ctx.drawImage(tmp, (bw - dw) / 2, (bh - dh) / 2, dw, dh);
  }

  /**
   * "Current image as Thumbnail" mode: redraw the list thumbnail of the set
   * whose image was just shown, from the already-decoded viewer image. This is
   * the fast path — the pixels are in memory already, so the small canvas is
   * just re-rasterized (cover-crop draw), no encode, no worker, no extra
   * memory. Called on every image change.
   */
  private refreshThumbFromCurrent(): void {
    if (!this.thumbFromCurrent || !this.currentImage) return;
    const { pkg, index, img } = this.currentImage;
    const canvas = this.thumbCanvasByPkg.get(pkg.id);
    if (canvas && canvas.parentElement) {
      this.drawThumb(canvas, img);
      canvas.dataset.baked = '1';
    }
    // persist as encrypted savegame thumbnail (debounced in main)
    this.deps.onCurrentThumbSave?.(pkg.id, index);
  }

  /** Draw a persisted (decrypted) current-image thumbnail into the set's list thumb. Called after unlock. */
  showCurrentThumb(pkgId: string, img: { width: number; height: number; data: Uint8ClampedArray }): void {
    if (!this.thumbFromCurrent) return;
    // the set may have just been unlocked and its list item not re-rendered yet —
    // make sure the thumb canvas is attached before drawing
    const pkg = this.deps.packages.find((p) => p.id === pkgId);
    if (pkg && pkg.status === 'open') this.renderPackageList();
    const canvas = this.thumbCanvasByPkg.get(pkgId);
    if (canvas && canvas.parentElement) {
      const data = img.data instanceof Uint8ClampedArray ? img.data : new Uint8ClampedArray(img.data as unknown as ArrayBuffer);
      this.drawThumb(canvas, { width: img.width, height: img.height, data });
      canvas.dataset.baked = '1'; // stored thumbnail must not overwrite this later
    }
  }

  /** Apply the thumbnail mode to all open sets (called when the checkbox is toggled). */
  private applyThumbMode(): void {
    for (const pkg of this.deps.packages) {
      if (pkg.status !== 'open') continue;
      const canvas = this.thumbCanvasByPkg.get(pkg.id);
      if (!canvas || !canvas.parentElement) continue;
      const cur = this.thumbFromCurrent
        ? this.imageCache.get(this.cacheKey(pkg.id, this.lastIndexByPackage.get(pkg.id) ?? 0))
        : undefined;
      if (cur) {
        this.drawThumb(canvas, cur.img);
        canvas.dataset.baked = '1';
      } else {
        delete canvas.dataset.baked;
        const stored = this.thumbCache.get(pkg.id);
        if (stored) {
          this.drawThumb(canvas, stored);
          canvas.dataset.baked = '1';
        } else {
          void this.loadThumbnail(pkg);
        }
      }
    }
  }

  /** Purge all cached/remembered viewer state for a removed package. */
  removePackageData(packageId: string): void {
    this.thumbCache.delete(packageId);
    this.thumbFailed.delete(packageId);
    this.thumbCanvasByPkg.get(packageId)?.remove();
    this.thumbCanvasByPkg.delete(packageId);
    for (const key of [...this.imageCache.keys()]) {
      if (key.startsWith(`${packageId}:`)) {
        const v = this.imageCache.get(key);
        this.imageCache.delete(key);
        if (v) this.cacheBytes -= v.bytes;
      }
    }
    for (const key of [...this.prefetchScheduled]) {
      if (key.startsWith(`${packageId}:`)) this.prefetchScheduled.delete(key);
    }
    this.lastIndexByPackage.delete(packageId);
    const si = this.selectedIds.indexOf(packageId);
    if (si >= 0) this.selectedIds.splice(si, 1);
    if (this.selection?.packageId === packageId) {
      const next = this.selectedIds.map((id) => this.deps.packages.find((p) => p.id === id)).find((p) => p && p.status === 'open');
      if (next) {
        // surgical invalidation only: bump showSeq so an in-flight showImage
        // for the removed set can no longer paint, and clear the current
        // display — but keep every OTHER set's cache, remembered position and
        // thumbnail (clearViewer would reset all of them to image 1/default)
        this.showSeq++;
        this.selection = null;
        this.currentImage = null;
        this.lastRendered = null;
        this.renderer?.clear();
        this.viewerEl.classList.remove('busy');
        this.nameEl.textContent = '';
        this.counterEl.textContent = '';
        this.updateNavButtons(null, 0);
        this.deps.onSelectPackage(next);
        void this.showPackage(next);
      } else {
        this.clearViewer(); // last set removed: nothing left to preserve
      }
    }
  }

  private lastRendered: { img: unknown; fx: RenderEffects } | null = null;

  /** Render the current image; skip entirely if image and fx are unchanged. */
  private renderCurrent(): void {
    if (!this.currentImage || !this.renderer) return;
    const img = this.currentImage.img;
    const fx = this.fx;
    const prev = this.lastRendered;
    if (prev && prev.img === img && prev.fx.chromaticAberration === fx.chromaticAberration && prev.fx.vignette === fx.vignette && prev.fx.deband === fx.deband) return;
    try {
      this.renderer.render(img, fx);
      this.lastRendered = { img, fx: { ...fx } };
    } catch (err) {
      this.rendererFallbackTo2d(err);
    }
  }

  private rendererFallbackTo2d(err?: unknown, deliberate = false): void {
    if (this.renderer?.kind === 'canvas2d') return;
    this.renderer?.dispose();
    // A canvas that already has a webgpu context can never provide a 2d
    // context, so the fallback needs a fresh canvas element in the DOM.
    const fresh = document.createElement('canvas');
    fresh.id = this.canvas.id;
    fresh.className = this.canvas.className;
    this.canvas.replaceWith(fresh);
    this.canvas = fresh;
    this.renderer = createCanvas2DRenderer(this.canvas);
    // log with details for future debugging, and show a longer, two-line toast:
    // line 1 = why WebGPU fell back (error vs deliberately disabled in Settings),
    // line 2 = whether native JXL decoding is used
    const reason = deliberate ? 'disabled in Settings' : err ? String((err as Error)?.message ?? err).slice(0, 160) : 'no WebGPU adapter/canvas context';
    perfLog('renderer-fallback', { from: 'webgpu', to: 'canvas2d', reason, deliberate: deliberate ? 1 : 0 });
    void probeNativeJxlDecode().then((native) => {
      toast(
        `${deliberate ? 'WebGPU disabled in Settings — using 2D rendering' : 'WebGPU failed on this device — using 2D rendering'}\nJXL decoding: ${native ? 'native browser decoder (fast)' : 'WASM fallback (slower)'}`,
        8000,
      );
    });
    this.lastRendered = null; // force re-render on the new renderer
    this.renderCurrent();
  }

  /** Restore a remembered image position (session savegame). */
  setLastIndex(packageId: string, index: number): void {
    this.lastIndexByPackage.set(packageId, index);
  }

  getLastIndex(packageId: string): number {
    return this.lastIndexByPackage.get(packageId) ?? 0;
  }

  isSelected(packageId: string): boolean {
    return this.selectedIds[0] === packageId;
  }

  /** Mark a package as the selected one in the list (without displaying it). */
  markSelected(packageId: string): void {
    this.selectedIds = [packageId];
    this.lastClickedId = packageId;
    this.highlightSelection();
  }

  /** Collapse the list selection to one package and display it. */
  selectOnly(pkg: PackageView): void {
    perfLog("selectOnly", {});
    this.selectedIds = [pkg.id];
    this.lastClickedId = pkg.id;
    if (pkg.status === 'open') {
      this.deps.onSelectPackage(pkg);
      void this.showPackage(pkg);
    }
    this.highlightSelection();
  }

  private toggleFullscreen(): void {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void this.viewerEl.requestFullscreen();
    }
  }

  /**
   * Move to the previous/next open set (same boundary logic as images:
   * at the first/last set, do nothing). Also selects it in the overview.
   */
  /** Sort mode for the package list (persisted locally, non-critical). */
  private sortMode: 'added' | 'name' | 'date' = 'added';
  /** Sort direction (persisted locally, non-critical). */
  private sortDir: 'asc' | 'desc' = 'asc';
  /** "Current image as Thumbnail" mode (persisted locally, non-critical). */
  private thumbFromCurrent = false;

  /** Packages in display order (Added = insertion order, Name = alphabetical, Date = addedAt), honoring the sort direction. */
  private sortedPackages(): PackageView[] {
    const dir = this.sortDir === 'desc' ? -1 : 1;
    if (this.sortMode === 'name') {
      return [...this.deps.packages].sort((a, b) => dir * a.fileName.localeCompare(b.fileName));
    }
    if (this.sortMode === 'date') {
      // Date = creation/modification time of the source file (persisted in the
      // savegame); falls back to when the set was added for old records
      return [...this.deps.packages].sort((a, b) => dir * ((a.createdAt ?? a.addedAt ?? 0) - (b.createdAt ?? b.addedAt ?? 0)));
    }
    const list = [...this.deps.packages];
    if (dir === -1) list.reverse();
    return list;
  }

  private stepSet(delta: number): void {
    const open = this.sortedPackages().filter((p) => p.status === 'open');
    if (open.length === 0) return;
    const curIdx = open.findIndex((p) => p.id === this.selection?.packageId);
    const nextIdx = curIdx < 0 ? (delta > 0 ? 0 : open.length - 1) : curIdx + delta;
    if (nextIdx < 0 || nextIdx >= open.length) return;
    // keyboard set navigation acts as a plain single selection
    this.selectedIds = [open[nextIdx].id];
    this.lastClickedId = open[nextIdx].id;
    this.deps.onSelectPackage(open[nextIdx]);
    void this.showPackage(open[nextIdx]);
  }

  /** Grey out the set arrows at the first/last set. */
  private updateSetNavButtons(): void {
    const open = this.sortedPackages().filter((p) => p.status === 'open');
    const curIdx = open.findIndex((p) => p.id === this.selection?.packageId);
    this.prevSetBtn.disabled = open.length === 0 || curIdx <= 0;
    this.nextSetBtn.disabled = open.length === 0 || curIdx < 0 || curIdx >= open.length - 1;
  }

  private step(delta: number): void {
    if (!this.selection) return;
    const pkg = this.deps.packages.find((p) => p.id === this.selection!.packageId);
    if (!pkg || pkg.status !== 'open') return;
    const next = this.selection.index + delta;
    if (next < 0 || next >= pkg.count) return;
    // While a not-yet-loaded image is still decoding, ignore hops to other
    // unloaded images: pressing right 3x must not queue three slow decodes
    // (AVIF/HEIC) that make the app unresponsive. Hopping to an already
    // cached/decoding image is always allowed and instantly cancels the pending
    // load (the showSeq guard in showImage), as is switching sets.
    if (this.loadPending && !this.imageCache.has(this.cacheKey(pkg.id, next)) && !this.inflightDecodes.has(this.cacheKey(pkg.id, next))) return;
    this.lastNavDir = delta; // bias the prefetch window towards the paging direction
    void this.showImage(pkg, next);
  }

  /** Select a package and show its last viewed image (first image if never opened). */
  async showPackage(pkg: PackageView): Promise<void> {
    if (pkg.status !== 'open' || pkg.count === 0) return;
    // Do NOT clear the cache on package switch: with several sets open the
    // LRU budget evicts cold entries naturally, while wiping would force a
    // full re-decode of the other set on every switch.
    const remembered = this.lastIndexByPackage.get(pkg.id) ?? 0;
    const index = Math.min(remembered, pkg.count - 1);
    await this.showImage(pkg, index);
  }

  private cacheKey(packageId: string, index: number): string {
    return `${packageId}:${index}`;
  }

  /**
   * Insert into the byte-budgeted LRU cache. Eviction is O(1): entries are
   * kept in access order (Map insertion order), so the front of the map is
   * always the least-recently-used entry and is evicted first until the new
   * entry fits the budget. A single entry larger than the budget is still
   * kept (the cache then holds just that image) — dropping it would make the
   * current image impossible to display.
   */
  private cachePut(key: string, img: ImageResult): void {
    const bytes = img.width * img.height * 4;
    const prev = this.imageCache.get(key);
    if (prev) {
      this.imageCache.delete(key);
      this.cacheBytes -= prev.bytes;
    }
    let evicted = 0;
    while (this.imageCache.size > 0 && this.cacheBytes + bytes > this.cacheBudget) {
      // evict by the retention matrix: far sets first, then entries beyond
      // their set's keep-window; LRU breaks ties
      let worst: string | undefined;
      let worstScore = -1;
      for (const k of this.imageCache.keys()) {
        const s = this.evictionScore(k);
        if (s > worstScore) {
          worstScore = s;
          worst = k;
        }
      }
      if (worst === undefined) break;
      const old = this.imageCache.get(worst);
      this.imageCache.delete(worst);
      if (old) this.cacheBytes -= old.bytes;
      evicted++;
    }
    this.imageCache.set(key, { img, bytes });
    this.cacheBytes += bytes;
    if (evicted > 0) perfLog('cache-evict', { evicted, cacheBytes: this.cacheBytes, cacheBudget: this.cacheBudget, cachedCount: this.imageCache.size });
  }

  /** Mark a cache entry as most-recently-used (O(1) re-insert at the tail). */
  private cacheTouch(key: string): void {
    const v = this.imageCache.get(key);
    if (v) {
      this.imageCache.delete(key);
      this.imageCache.set(key, v);
    }
  }

  /**
   * Decode one image, deduplicated across foreground and background callers.
   * `high` routes to the reserved worker 0 (the image about to be shown);
   * otherwise the least-busy non-reserved worker is used.
   */
  private decodeImage(pkg: PackageView, index: number, high: boolean): Promise<ImageResult> {
    const key = this.cacheKey(pkg.id, index);
    const existing = this.inflightDecodes.get(key);
    if (existing) return existing;
    const t0 = performance.now();
    const p = (high
      ? this.deps.worker.getImageHigh(pkg.id, index, pkg.readOnly)
      : this.deps.worker.getImage(pkg.id, index, pkg.readOnly)
    ).then((img) => {
      // per-decode diagnostics: which backend, decrypt vs decode split (no names — ids only)
      perfLog('decode', {
        pkg: pkg.id,
        index,
        ms: Math.round(performance.now() - t0),
        decryptMs: img.decryptMs ?? -1,
        decodeMs: img.decodeMs ?? -1,
        backend: img.backend === 'native' ? 1 : 0,
        w: img.width,
        h: img.height,
        high: high ? 1 : 0,
      });
      return img;
    }).finally(() => this.inflightDecodes.delete(key));
    this.inflightDecodes.set(key, p);
    return p;
  }

  /**
   * Serial background queue that pre-bakes renderer output (GPU texture upload
   * / CPU effect pass) for prefetched images, so navigating to them is instant.
   * Runs one item at a time and yields between items to keep navigation snappy.
   */
  private prewarmQueue: { img: ImageResult; prio: number }[] = [];
  private prewarmRunning = false;
  /** Upper bound so a huge set can never pile up thousands of bakes. */
  private static readonly PREWARM_MAX = 64;
  private queuePrewarm(img: ImageResult, prio = 1): void {
    // no background caching while in Encrypt/Edit/Export views. While the user
    // is interacting the queue is KEPT (not dropped) — drainPrewarm just yields
    // longer between items, so textures are still baked ahead of navigation
    // instead of every hop paying the full upload at render time.
    if (!this.deps.isActive()) {
      this.prewarmQueue.length = 0;
      return;
    }
    this.prewarmQueue.push({ img, prio });
    // backpressure: drop the lowest-priority (highest prio number) entries
    while (this.prewarmQueue.length > MainView.PREWARM_MAX) {
      let worst = 0;
      for (let i = 1; i < this.prewarmQueue.length; i++) if (this.prewarmQueue[i].prio > this.prewarmQueue[worst].prio) worst = i;
      this.prewarmQueue.splice(worst, 1);
    }
    if (!this.prewarmRunning) void this.drainPrewarm();
  }
  private async drainPrewarm(): Promise<void> {
    this.prewarmRunning = true;
    for (;;) {
      if (this.prewarmQueue.length === 0) break;
      if (!this.deps.isActive()) {
        this.prewarmQueue.length = 0;
        break;
      }
      // No extra yield while the user is interacting: a cache-hit render runs
      // synchronously inside the input event's task, so a bake can never block
      // it, and the per-item setTimeout(0) below already lets input tasks
      // interleave between bakes. (Yielding longer here starved prewarm during
      // continuous navigation, so cached hops paid the texture upload at render.)

      // lowest prio number first (0 = neighborhood of the shown image, 1 = selected set, 2 = other sets)
      let best = 0;
      for (let i = 1; i < this.prewarmQueue.length; i++) if (this.prewarmQueue[i].prio < this.prewarmQueue[best].prio) best = i;
      const { img } = this.prewarmQueue.splice(best, 1)[0];
      try {
        this.renderer?.prewarm(img, this.fx);
      } catch {
        /* prewarm is best-effort; render will redo the work on demand */
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    this.prewarmRunning = false;
    if (this.prewarmQueue.length > 0 && this.deps.isActive()) {
      setTimeout(() => {
        if (this.prewarmQueue.length > 0 && !this.prewarmRunning && this.deps.isActive()) void this.drainPrewarm();
      }, 50);
    }
  }

  /**
   * Retention matrix, by package-list distance from the active set:
   *   active set      -> keep everything that fits the byte budget ("all")
   *   distance 1      -> keep 5 images around that set's remembered frame
   *   distance 2      -> keep 1 image (the remembered frame)
   *   distance >= 3   -> keep nothing (flushed; the busy spinner covers loads)
   * The byte budget is still the hard cap on top of this. Sets that don't
   * exist above/below simply have no entries at that distance.
   */
  private keepCountFor(dist: number): number {
    if (dist === 0) return Infinity;
    if (dist === 1) return 5;
    if (dist === 2) return 1;
    return 0;
  }

  /** Distance of a set from the active set in package-list display order. */
  private setDistance(pid: string): number {
    const order = this.sortedPackages().map((p) => p.id);
    const active = this.selection?.packageId;
    const a = active ? order.indexOf(active) : -1;
    const b = order.indexOf(pid);
    if (a < 0 || b < 0) return Number.MAX_SAFE_INTEGER;
    return Math.abs(a - b);
  }

  /** Window center used for a set's keep-quota: current frame for the active set, remembered frame otherwise. */
  private windowCenter(pid: string, dist: number): number {
    if (dist === 0) return this.selection?.index ?? 0;
    return this.lastIndexByPackage.get(pid) ?? 0;
  }

  /**
   * Proactively flush everything outside the retention matrix (called when the
   * active set changes), so far sets never occupy budget even between decodes.
   */
  private enforceRetention(): void {
    const perSet = new Map<string, { dist: number; center: number; entries: [string, number][] }>();
    for (const key of [...this.imageCache.keys()]) {
      const sep = key.indexOf(':');
      const pid = key.slice(0, sep);
      const idx = Number(key.slice(sep + 1));
      const dist = this.setDistance(pid);
      let info = perSet.get(pid);
      if (!info) {
        info = { dist, center: this.windowCenter(pid, dist), entries: [] };
        perSet.set(pid, info);
      }
      info.entries.push([key, idx]);
    }
    for (const info of perSet.values()) {
      const keep = this.keepCountFor(info.dist);
      if (info.entries.length <= keep) continue;
      // keep the `keep` entries closest to the window center, evict the rest
      // (sort closest-first so slice(keep) drops the farthest)
      info.entries.sort((a, b) => Math.abs(a[1] - info.center) - Math.abs(b[1] - info.center));
      for (const [key] of info.entries.slice(keep)) {
        const v = this.imageCache.get(key);
        this.imageCache.delete(key);
        if (v) this.cacheBytes -= v.bytes;
      }
    }
  }

  /**
   * Eviction score: higher = evict first. Far sets first (distance), then entries
   * beyond their set's keep-window (distance from the window center). Ties go
   * to the least-recently-used entry (Map order iteration keeps the first max).
   */
  private evictionScore(key: string): number {
    const sep = key.indexOf(':');
    const pid = key.slice(0, sep);
    const idx = Number(key.slice(sep + 1));
    const dist = this.setDistance(pid);
    const rank = Math.abs(idx - this.windowCenter(pid, dist));
    return dist * 1e9 + rank * 1e4;
  }

  /**
   * Windowed background prefetch matching the retention matrix: a window around
   * the shown image of the active set (biased in the paging direction, its
   * immediate +/-1 neighbors on the reserved worker 0), 5 images around the
   * remembered frame of distance-1 sets, 1 image for distance-2 sets, and
   * nothing beyond that.
   */
  private static readonly PREFETCH_BACK = 3;
  private static readonly PREFETCH_FWD = 10;
  /** Cache keys with a background decode already scheduled (dedupe). */
  private prefetchScheduled = new Set<string>();
  /** Last image-navigation direction (+1/-1), used to bias the prefetch window. */
  private lastNavDir = 0;

  /** Called when the main view becomes visible again: resume background caching. */
  resumePrefetch(): void {
    perfLog('prefetch-resume', {});
    this.prefetchAllOpen();
  }

  /**
   * Background decode throttle: at most (computeWorkers - 1) backfill decodes
   * run concurrently, so the high-priority worker always stays free for the
   * image the user is actually viewing.
   */
  private bgActive = 0;
  private bgWaiters: (() => void)[] = [];
  private bgMax(): number {
    if (this.userActive) return 0; // user interacting: all workers free for the foreground
    return Math.max(1, this.deps.worker.computeCount - 1);
  }
  private async acquireBg(): Promise<void> {
    if (this.bgActive < this.bgMax()) {
      this.bgActive++;
      return;
    }
    await new Promise<void>((r) => this.bgWaiters.push(r));
    this.bgActive++;
  }
  private releaseBg(): void {
    this.bgActive--;
    this.bgWaiters.shift()?.();
  }

  /**
   * Schedule background decodes for what the user will look at next:
   * the active set gets a window around the shown frame (expanding as the
   * user navigates); every other open set gets only its remembered frame, so
   * switching to it is instant without decoding whole sets up front.
   * Paused entirely while not in the main view or while the user interacts.
   */
  private prefetchAllOpen(): void {
    if (!this.deps.isActive() || this.userActive) {
      perfLog('prefetch-paused', {});
      return;
    }
    perfLog('prefetch-start', { open: this.deps.packages.filter((p) => p.status === 'open').length });
    const order = this.sortedPackages();
    const activePos = order.findIndex((p) => p.id === this.selection?.packageId);
    // bias the active set's backward window in the direction the user is paging
    const back = this.lastNavDir < 0 ? MainView.PREFETCH_FWD : MainView.PREFETCH_BACK;
    for (const pkg of this.deps.packages) {
      if (pkg.status !== 'open' || pkg.count === 0) continue;
      const pos = order.indexOf(pkg);
      const dist = activePos < 0 || pos < 0 ? Number.MAX_SAFE_INTEGER : Math.abs(pos - activePos);
      const center = dist === 0 ? this.selection!.index : (this.lastIndexByPackage.get(pkg.id) ?? 0);
      if (dist === 0) {
        // active set: prefetch back a little, but always all the way to the
        // END of the set — otherwise the last images of a large set are never
        // prefetched and page in cold/slow when the user reaches them. The LRU
        // byte budget still bounds how much actually stays cached.
        this.schedulePrefetchWindow(pkg, center, back, pkg.count, false);
      } else if (dist === 1) {
        // sets directly above/below the active one: 5 images around their
        // remembered frame; the remembered frame itself is the most likely
        // switch target, so it decodes on the reserved high-priority worker
        this.schedulePrefetchWindow(pkg, center, 2, 2, true);
      } else if (dist === 2) {
        // two sets away: only the remembered frame
        this.schedulePrefetchWindow(pkg, center, 0, 0, false);
      }
      // distance >= 3: nothing prefetched — the busy spinner covers those loads
    }
  }

  /** Schedule background decodes for [center-back, center+fwd] of a set. */
  private schedulePrefetchWindow(pkg: PackageView, center: number, back: number, fwd: number, highCenter: boolean): void {
    const isActive = pkg.id === this.selection?.packageId;
    const lo = Math.max(0, center - back);
    const hi = Math.min(pkg.count - 1, center + fwd);
    // nearest frames first, so the pool picks them up in that order
    const order = Array.from({ length: hi - lo + 1 }, (_, k) => lo + k)
      .sort((a, b) => Math.abs(a - center) - Math.abs(b - center) || a - b);
    for (const i of order) {
      const key = this.cacheKey(pkg.id, i);
      if (this.imageCache.has(key) || this.prefetchScheduled.has(key)) continue;
      this.prefetchScheduled.add(key);
      // high-priority worker: the active set's immediate neighbors, plus the
      // remembered frame of adjacent sets (the likely next set switch)
      const high = (isActive && Math.abs(i - center) === 1) || (highCenter && i === center);
      void (async () => {
        if (!high) await this.acquireBg(); // throttle backfill, keep worker 0 free
        try {
          if (!this.deps.isActive() || this.userActive) return; // paused in other views or while the user interacts
          const img = await this.decodeImage(pkg, i, high);
          this.cachePut(key, img);
          perfLog('prefetch-decoded', {});
          // only the active set gets pre-baked on the main thread; other sets
          // bake on demand when first viewed
          if (isActive) this.queuePrewarm(img, Math.abs(i - center));
        } catch {
          /* single image failed; skip it */
        } finally {
          this.prefetchScheduled.delete(key);
          if (!high) this.releaseBg();
        }
      })();
    }
  }

  /** Monotonic navigation counter: only the newest showImage may touch the viewer. */
  private showSeq = 0;
  /** True while the currently shown image's cache-miss decode is still running. */
  private loadPending = false;

  async showImage(pkg: PackageView, index: number, allowRetry = true): Promise<void> {
    perfLog("showImage-enter", { index });
    const seq = ++this.showSeq;
    const changedSet = this.selection?.packageId !== pkg.id;
    this.selection = { packageId: pkg.id, index };
    this.lastIndexByPackage.set(pkg.id, index);
    if (changedSet) this.enforceRetention(); // flush everything outside the retention matrix
    this.deps.onImageShown?.(pkg.id, index);
    // update the HUD immediately so it reflects the target image even while
    // its decode is still running (previously the old name/counter stayed up
    // for the whole decode)
    this.nameEl.textContent = pkg.fileNames?.[index] ?? pkg.names[index] ?? pkg.fileName;
    this.counterEl.textContent = `${index + 1} / ${pkg.count}`;
    // switching images forgets unsaved fx setting changes: revert to the
    // persisted savegame values (in-memory snapshot — no storage I/O on the
    // navigation hot path)
    revertEffectSettings();
    const t0 = performance.now();
    let cacheHit = false;
    try {
      const key = this.cacheKey(pkg.id, index);
      let cached = this.imageCache.get(key);
      this.loadPending = !cached; // a hit shows instantly (and cancels any pending load via showSeq)
      if (!cached) {
        // cache miss: briefly pause background work so this image's decrypt jumps
        // the store worker's queue, then let prefetch continue on the other
        // workers (worker 0 is reserved for this decode, so it is never delayed
        // by background). The finally below resumes immediately when done.
        this.pauseBackgroundFor(400);
        this.viewerEl.classList.add('busy');
        // the image being viewed goes through the reserved worker 0 (background
        // never touches it) and joins an already-running decode of the same image
        // instead of queueing a duplicate — so every worker is effectively free for
        // exactly this picture
        let decoded: ImageResult;
        try {
          decoded = await this.decodeImage(pkg, index, true);
        } catch (err) {
          if (seq === this.showSeq) this.loadPending = false;
          if (seq !== this.showSeq) return; // superseded by a newer navigation
          // A DECODE failure (e.g. WASM out-of-memory) must not leave the viewer
          // dead: flush the decoded-image cache once and retry. A render failure
          // must NOT do this — the cached decoded images are still perfectly
          // good, and wiping them made every set switch slow again.
          if (allowRetry) {
            this.imageCache.clear();
            this.cacheBytes = 0;
            perfLog('decode-fail-flush', { cacheBytes: 0 });
            toast('Memory pressure — cache flushed, retrying…');
            void this.showImage(pkg, index, false);
          } else {
            perfLog('decode-fail', { msg: String((err as Error).message).slice(0, 80) });
            toast(`Could not display image: ${(err as Error).message}`);
          }
          return;
        }
        if (seq !== this.showSeq) return; // superseded by a newer navigation
        this.loadPending = false;
        this.cachePut(key, decoded);
        cached = this.imageCache.get(key);
      } else {
        cacheHit = true;
        this.cacheTouch(key);
      }
      if (!cached) throw new Error('image unavailable');
      const img = cached.img;
      this.currentImage = { pkg, index, img };
      this.refreshThumbFromCurrent();
      if (!this.renderer) {
        this.renderer = await createRenderer(this.canvas, (err) => this.rendererFallbackTo2d(err));
        if (seq !== this.showSeq) return;
      }
      const t1 = performance.now();
      this.renderCurrent();
      const t2 = performance.now();
      (window as unknown as { __nav?: unknown[] }).__nav = [
        ...(((window as unknown as { __nav?: unknown[] }).__nav as unknown[]) ?? []).slice(-19),
        { hit: cacheHit, decode: Math.round(t1 - t0), render: Math.round(t2 - t1), total: Math.round(t2 - t0), kind: this.renderer?.kind },
      ];
      perfLog('nav', {
        hit: cacheHit ? 1 : 0,
        decode: Math.round(t1 - t0),
        render: Math.round(t2 - t1),
        total: Math.round(t2 - t0),
        kind: this.renderer?.kind ?? 'none',
        cacheBytes: this.cacheBytes,
        cacheBudget: this.cacheBudget,
        cachedCount: this.imageCache.size,
        prewarmQ: this.prewarmQueue.length,
        inflight: this.inflightDecodes.size,
        scheduled: this.prefetchScheduled.size,
      });
      // windowed prefetch around the shown frame + remembered frames of other sets
      this.prefetchAllOpen();
      // bump the whole prefetch window around the current image to the front of
      // the prewarm queue, so hopping to any already-decoded neighbor is a pure
      // texture bind (no upload on the render path)
      const back = this.lastNavDir < 0 ? MainView.PREFETCH_FWD : MainView.PREFETCH_BACK;
      const fwd = this.lastNavDir > 0 ? MainView.PREFETCH_FWD : MainView.PREFETCH_BACK;
      for (let i = Math.max(0, index - back); i <= Math.min(pkg.count - 1, index + fwd); i++) {
        const n = this.imageCache.get(this.cacheKey(pkg.id, i));
        if (n) this.queuePrewarm(n.img, 0);
      }
    } catch (err) {
      // render-side failure (GPU hiccup, context loss): keep the cache — the
      // decoded images are still valid, only this paint failed
      perfLog('render-fail', { msg: String((err as Error).message).slice(0, 80) });
      toast(`Could not display image: ${(err as Error).message}`);
    } finally {
      // callback-driven resume: once the newest navigation has settled, let
      // background caching continue immediately; drop the busy spinner only
      // when this call is still the newest navigation
      if (seq === this.showSeq) {
        this.resumeBackground();
        this.viewerEl.classList.remove('busy');
      }
    }
    this.updateNavButtons(pkg, index);
    this.updateSetNavButtons();
    this.highlightSelection();
  }

  /** Grey out prev/next when there is nowhere to go. */
  private updateNavButtons(pkg: PackageView | null, index: number): void {
    this.prevBtn.disabled = !pkg || index <= 0;
    this.nextBtn.disabled = !pkg || index >= pkg.count - 1;
  }

  clearViewer(): void {
    // bump the navigation counter so a showImage still awaiting its decode
    // becomes stale and can no longer paint after the viewer was cleared
    // (this is what kept the last image on screen when all sets were removed)
    this.showSeq++;
    this.selection = null;
    this.currentImage = null;
    this.lastRendered = null;
    this.imageCache.clear();
    this.prefetchScheduled.clear();
    this.prewarmQueue.length = 0;
    this.cacheBytes = 0;
    this.lastIndexByPackage.clear();
    this.thumbCache.clear();
    this.thumbInFlight.clear();
    this.thumbFailed.clear();
    for (const c of this.thumbCanvasByPkg.values()) c.remove();
    this.thumbCanvasByPkg.clear();
    this.renderer?.clear();
    this.viewerEl.classList.remove('busy');
    this.nameEl.textContent = '';
    this.counterEl.textContent = '';
    this.updateNavButtons(null, 0);
    this.updateSetNavButtons();
  }

  /** Live list items keyed by package id — reused across renders, never rebuilt wholesale. */
  private listItems = new Map<string, HTMLLIElement>();
  /** Live folder header items keyed by folder id. */
  private folderItems = new Map<string, HTMLLIElement>();

  renderPackageList(): void {
    const order = this.sortedPackages();
    const seen = new Set<string>();
    const seenFolders = new Set<string>();
    const appendPkg = (pkg: PackageView, folderDepth: number): void => {
      seen.add(pkg.id);
      let li = this.listItems.get(pkg.id);
      if (!li) {
        li = this.buildPackageItem(pkg);
        this.listItems.set(pkg.id, li);
      }
      li.classList.toggle('in-folder', folderDepth >= 0);
      li.style.marginLeft = folderDepth >= 0 ? `${(folderDepth + 1) * 16}px` : '';
      this.updatePackageItem(li, pkg);
      this.listEl.append(li); // moves the existing node into place (cheap no-op when already there)
    };
    // sets without a folder first, in the current sort order
    for (const pkg of order) {
      if (!this.deps.folderOfPkg(pkg.id)) appendPkg(pkg, -1);
    }
    // then the folder tree (roots first, children nested + indented, each
    // sorted by name), with each folder's sets underneath (current sort order)
    const byParent = new Map<string | null, FolderView[]>();
    for (const f of this.deps.folders) {
      const key = f.parentId ?? null;
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key)!.push(f);
    }
    for (const list of byParent.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    const renderFolder = (folder: FolderView, depth: number): void => {
      seenFolders.add(folder.id);
      let head = this.folderItems.get(folder.id);
      if (!head) {
        head = this.buildFolderItem(folder);
        this.folderItems.set(folder.id, head);
      }
      head.style.marginLeft = `${depth * 16}px`;
      this.updateFolderItem(head, folder);
      this.listEl.append(head);
      if (!folder.collapsed) {
        for (const pkg of order) {
          if (this.deps.folderOfPkg(pkg.id) === folder.id) appendPkg(pkg, depth);
        }
        for (const child of byParent.get(folder.id) ?? []) renderFolder(child, depth + 1);
      }
    };
    for (const root of byParent.get(null) ?? []) renderFolder(root, 0);
    // drop list items of packages that no longer exist
    for (const [id, li] of [...this.listItems]) {
      if (!seen.has(id)) {
        li.remove();
        this.listItems.delete(id);
      }
    }
    // drop folder headers that no longer exist
    for (const [id, li] of [...this.folderItems]) {
      if (!seenFolders.has(id)) {
        li.remove();
        this.folderItems.delete(id);
      }
    }
    // drop selections of packages that no longer exist
    this.selectedIds = this.selectedIds.filter((id) => this.deps.packages.some((p) => p.id === id));
    if (this.selectedIds.length === 0 && this.deps.packages.length > 0) this.selectedIds = [this.deps.packages[0].id];
    this.highlightSelection();
    this.updateSetNavButtons();
  }

  /** Folder header row: collapse toggle, name, set count, delete button; accepts set drops to assign. */
  private buildFolderItem(folder: FolderView): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'pkg-folder';
    li.dataset.folderId = folder.id;

    const toggle = document.createElement('button');
    toggle.className = 'btn small folder-toggle';
    toggle.title = 'Expand/collapse';
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      const f = this.deps.folders.find((x) => x.id === li.dataset.folderId);
      if (f) this.deps.onToggleFolder(f);
    });

    const name = document.createElement('span');
    name.className = 'pkg-folder-name';

    const count = document.createElement('span');
    count.className = 'pkg-meta';

    const del = document.createElement('button');
    del.className = 'btn small folder-del';
    del.textContent = '✕';
    del.title = 'Delete folder (also removes its sets from the app)';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      const f = this.deps.folders.find((x) => x.id === li.dataset.folderId);
      if (f) this.deps.onDeleteFolder(f);
    });

    li.append(toggle, name, count, del);

    // drag a set onto the folder header to assign it
    li.addEventListener('dragover', (e) => {
      e.preventDefault();
      li.classList.add('drag-over');
    });
    li.addEventListener('dragleave', () => li.classList.remove('drag-over'));
    li.addEventListener('drop', (e) => {
      e.preventDefault();
      li.classList.remove('drag-over');
      const pkgId = e.dataTransfer?.getData('text/plain');
      if (pkgId && li.dataset.folderId) this.deps.onAssignFolder(pkgId, li.dataset.folderId);
    });
    return li;
  }

  private updateFolderItem(li: HTMLLIElement, folder: FolderView): void {
    const members = this.deps.packages.filter((p) => this.deps.folderOfPkg(p.id) === folder.id).length;
    (li.querySelector('.folder-toggle') as HTMLButtonElement).textContent = folder.collapsed ? '▸' : '▾';
    (li.querySelector('.pkg-folder-name') as HTMLSpanElement).textContent = folder.name;
    (li.querySelector('.pkg-meta') as HTMLSpanElement).textContent = `${members} set${members === 1 ? '' : 's'}`;
  }

  /** Build the (stable) DOM skeleton of one package list item; click handling looks the package up by id at event time. */
  private buildPackageItem(pkg: PackageView): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'pkg-item';
    li.dataset.id = pkg.id;
    // draggable so a set can be dropped onto a folder header to assign it
    li.draggable = true;
    li.addEventListener('dragstart', (e) => {
      e.dataTransfer!.setData('text/plain', li.dataset.id ?? '');
      e.dataTransfer!.effectAllowed = 'move';
    });

    // thumbnail area: decoded 720p thumb for open sets, placeholder otherwise
    const thumbBox = document.createElement('div');
    thumbBox.className = 'pkg-thumb';
    const info = document.createElement('div');
    info.className = 'pkg-info';
    const name = document.createElement('span');
    name.className = 'pkg-name';
    const meta = document.createElement('span');
    meta.className = 'pkg-meta';
    info.append(name, meta);
    thumbBox.append(info);
    li.append(thumbBox);

    li.addEventListener('click', (e) => {
        // look the package up by id at event time — the list item is reused
        // across renders and the PackageView object may have been replaced
        const pkg = this.deps.packages.find((p) => p.id === li.dataset.id);
        if (!pkg) return;
        if (e.shiftKey && this.lastClickedId) {
          // range select in display order (like Windows Explorer)
          const order = this.sortedPackages().map((p) => p.id);
          const a = order.indexOf(this.lastClickedId);
          const b = order.indexOf(pkg.id);
          if (a >= 0 && b >= 0) {
            const lo = Math.min(a, b), hi = Math.max(a, b);
            this.selectedIds = order.slice(lo, hi + 1);
            this.lastClickedId = pkg.id;
            this.applySelectionDisplay();
            this.highlightSelection();
            return;
          }
        }
        if (e.ctrlKey || e.metaKey) {
          // toggle in multi-selection
          const i = this.selectedIds.indexOf(pkg.id);
          if (i >= 0) this.selectedIds.splice(i, 1);
          else this.selectedIds.push(pkg.id);
          if (this.selectedIds.length === 0) this.selectedIds = [pkg.id];
          this.lastClickedId = pkg.id;
          this.applySelectionDisplay();
          this.highlightSelection();
          return;
        }
        // plain click: single selection
        this.selectedIds = [pkg.id];
        this.lastClickedId = pkg.id;
        if (pkg.status === 'open') {
          this.deps.onSelectPackage(pkg);
          void this.showPackage(pkg);
        } else if (pkg.status === 'locked') {
          this.deps.onUnlockPackage(pkg);
        } else {
          toast(pkg.errorMessage ?? 'Corrupt package');
        }
        this.highlightSelection();
      });
    return li;
  }

  /**
   * Update one list item in place (texts, state class, thumbnail). The thumb
   * canvas is persistent per package and only baked once — re-attaching it here
   * is a cheap DOM move, not a re-decode/re-raster of the 720p image.
   */
  private updatePackageItem(li: HTMLLIElement, pkg: PackageView): void {
    const thumbBox = li.querySelector('.pkg-thumb') as HTMLDivElement;
    const name = li.querySelector('.pkg-name') as HTMLSpanElement;
    const meta = li.querySelector('.pkg-meta') as HTMLSpanElement;
    name.textContent = pkg.fileName;
    if (pkg.status === 'open') meta.textContent = `${pkg.count} image${pkg.count === 1 ? '' : 's'}${pkg.readOnly ? ' (read-only)' : ''}`;
    else if (pkg.status === 'locked') meta.textContent = 'locked';
    else meta.textContent = 'error';
    meta.className = `pkg-meta state-${pkg.status}`;
    if (pkg.status === 'error' && pkg.errorMessage) li.title = pkg.errorMessage;
    else li.removeAttribute('title');
    if (pkg.status === 'open') {
      thumbBox.classList.remove('placeholder');
      const canvas = this.ensureThumbCanvas(pkg);
      if (canvas.parentElement !== thumbBox) thumbBox.prepend(canvas);
      // "Current image as Thumbnail": draw the set's currently viewed image
      // (already decoded for the viewer — no worker, no re-encode); fall back
      // to the stored thumbnail when this set was never viewed this session
      const cur = this.thumbFromCurrent
        ? this.imageCache.get(this.cacheKey(pkg.id, this.lastIndexByPackage.get(pkg.id) ?? 0))
        : undefined;
      if (cur) {
        this.drawThumb(canvas, cur.img);
        canvas.dataset.baked = '1';
      } else {
        void this.loadThumbnail(pkg);
      }
    } else {
      thumbBox.classList.add('placeholder');
      thumbBox.querySelector('.pkg-thumb-canvas')?.remove();
    }
  }

  /** The first selected (open) package is the one displayed in the viewer. */
  private applySelectionDisplay(): void {
    const first = this.selectedIds.map((id) => this.deps.packages.find((p) => p.id === id)).find((p) => p && p.status === 'open')
      ?? this.deps.packages.find((p) => p.id === this.selectedIds[0]);
    if (first && first.status === 'open' && first.id !== this.selection?.packageId) {
      this.deps.onSelectPackage(first);
      void this.showPackage(first);
    }
  }

  private highlightSelection(): void {
    for (const li of Array.from(this.listEl.children)) {
      li.classList.toggle('selected', this.selectedIds.includes(li.getAttribute('data-id') ?? ''));
    }
  }

  /** Brief "wrong password, skipped" indicator on a package list item. */
  flashWrongPassword(pkg: PackageView): void {
    const li = this.listEl.querySelector(`[data-id="${pkg.id}"]`);
    if (li) {
      li.classList.add('wrong-password');
      window.setTimeout(() => li.classList.remove('wrong-password'), 1600);
    }
    toast('Wrong password, skipped');
  }
}
