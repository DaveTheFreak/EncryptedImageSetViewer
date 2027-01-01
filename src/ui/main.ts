/**
 * App bootstrap: view switching (one root div per view, show/hide), the
 * Files menu actions, import flow (picker + drag & drop), and the
 * try-then-prompt password resolution across multiple packages.
 * Passwords/keys/decrypted data are memory-only. The only thing persisted is
 * the ENCRYPTED package bytes + small metadata (IndexedDB session savegame),
 * so open sets can be restored locked on the next start — the password is
 * still required to view them.
 */
import './styles.css';
import { WorkerPool } from './worker-pool.js';
import { MainView } from './main-view.js';
import { EncryptView } from './encrypt-view.js';
import { ExportSetView } from './export-set-view.js';
import { SettingsView } from './settings-view.js';
import { promptPassword, promptText, confirmDialog, choiceDialog, toast } from './password-dialog.js';
import { perfLog, getPerfLog, getPerfLogText, isDevMode } from './perflog.js';
import { isBrowserDecodeEnabled, is64BitEncoderEnabled, getMaxDecodeRes, maxDecodeResPixels, setFeatureAvailability } from './app-settings.js';
import { setNativeJxlEnabled, probeNativeJxlDecode, probeEncoder64, setEncoder64Allowed, wasmMemory64Supported } from '../core/jxl.js';
import { detectWebGpuAvailable } from './renderer.js';
import { Password } from '../core/kdf.js';
import { SessionStore } from '../core/session.js';
import { savePackageBlob, putMeta, getAllPackages, deletePackage, getAllFolders, putFolder, deleteFolder as deleteFolderRecord } from '../core/session-store.js';
import type { PackageView, FolderView } from './state.js';
import { collectPackageFilesFromFolder, collectPackageFilesFromDirHandle, packageFilesFromDirectoryInput, buildFolderTree, type EntryLike, type DirHandleLike, type CollectedFile } from './folder-import.js';
import { progressOpen, progressSet, progressClose } from './progress-dialog.js';

const app = document.getElementById('app');
if (!app) throw new Error('missing #app root');

const worker = new WorkerPool();
// Dev-only debug handles (?dev=1, i.e. Start Dev.bat). The pool can decrypt
// entries, so these must NOT be reachable in the shipping build — the
// shippable Start.bat serves the app without the parameter.
if (isDevMode()) {
  (window as unknown as { __pool: WorkerPool }).__pool = worker;
  (window as unknown as { __perflog: typeof getPerfLog }).__perflog = getPerfLog;
  (window as unknown as { __perflogText: typeof getPerfLogText }).__perflogText = getPerfLogText;
}

// Dev-mode perf overlay (only with ?dev=1, i.e. Start Dev.bat): a small
// always-on-top readout of the most recent nav/decode timings, so a manual
// dev run shows at a glance whether navigation or decoding is slow — no
// devtools needed. Shippable Start.bat never shows this.
if (isDevMode()) {
  const el = document.createElement('div');
  el.id = 'dev-perf-overlay';
  el.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:99999;font:11px/1.5 monospace;background:rgba(0,0,0,.75);color:#7f7;padding:6px 8px;border-radius:6px;pointer-events:none;white-space:pre;max-width:46vw;';
  document.body.appendChild(el);
  setInterval(() => {
    const log = getPerfLog();
    const navs = log.filter((e) => e.ev === 'nav').slice(-3);
    const decs = log.filter((e) => e.ev === 'decode').slice(-3);
    const enc = log.filter((e) => e.ev === 'encoder64').slice(-1)[0];
    const encs = log.filter((e) => e.ev === 'encode-source').slice(-3);
    el.textContent =
      'enc64:' + (enc ? ` worker=${enc.worker} forced=${enc.forced} mem64=${enc.memory64}` : ' probing…') + '\n' +
      'nav:  ' + (navs.map((n) => `hit=${n.hit} tot=${n.total}ms r=${n.render}ms ${n.kind}`).join(' | ') || '-') + '\n' +
      'dec:  ' + (decs.map((d) => `${d.ms}ms be=${d.backend} ${d.w}x${d.h}`).join(' | ') || '-') + '\n' +
      'enc:  ' + (encs.map((e) => `64=${e.encoder64} e${e.effort} ${e.downscaled ? 'down' : 'full'} ${e.outKB}KB${e.lossy ? ' LOSSY' : ''}`).join(' | ') || '-');
  }, 500);
}
perfLog('startup', {
  cores: navigator.hardwareConcurrency || 0,
  deviceMemoryGB: (navigator as Navigator & { deviceMemory?: number }).deviceMemory || 0,
  workers: worker.size,
  computeWorkers: worker.computeCount,
  secureContext: typeof isSecureContext !== 'undefined' && isSecureContext ? 1 : 0,
  crossOriginIsolated: typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated ? 1 : 0,
  hasGpu: typeof navigator !== 'undefined' && 'gpu' in navigator && !!navigator.gpu ? 1 : 0,
  ua: navigator.userAgent.slice(0, 100),
  platform: navigator.platform ?? '',
  dpr: window.devicePixelRatio || 0,
  screenW: window.screen?.width ?? 0,
  screenH: window.screen?.height ?? 0,
  browserDecode: isBrowserDecodeEnabled() ? 1 : 0,
});
// apply the persisted Settings toggles: native JXL decode in every worker + main thread
setNativeJxlEnabled(isBrowserDecodeEnabled());
worker.setNativeJxlEnabled(isBrowserDecodeEnabled());

// apply the force-disable-64 testing toggle, then probe once whether this
// browser can run the shipped 64-bit (memory64) JXL encoder; the 32-bit
// fallback with its pixel cap is used when it cannot or is force-disabled
const enc64Allowed = is64BitEncoderEnabled();
setEncoder64Allowed(enc64Allowed);
void worker.setEncoder64Allowed(enc64Allowed);

// apply the persisted Settings "Max decoding resolution" viewing-decode cap
// (slider 1–8 = N K long edge, 9 = unlimited -> 0 = no cap) to every worker
void worker.setMaxDecodeRes(maxDecodeResPixels(getMaxDecodeRes()));
void (async () => {
  const mainAvail = await probeEncoder64();
  const workerAvail = await worker.probeEncoder64();
  perfLog('encoder64', { main: mainAvail ? 1 : 0, worker: workerAvail ? 1 : 0, enabled: enc64Allowed ? 1 : 0, memory64: wasmMemory64Supported() ? 1 : 0 });
})();

// startup feature detection: grey out Settings checkboxes for features this
// browser/device can't do (WebGPU adapter, native JXL decode)
void (async () => {
  const [webgpu, nativeDecode] = await Promise.all([detectWebGpuAvailable(), probeNativeJxlDecode()]);
  const memory64 = wasmMemory64Supported();
  setFeatureAvailability({ webgpu, nativeDecode, memory64 });
  perfLog('feature-availability', { webgpu: webgpu ? 1 : 0, nativeDecode: nativeDecode ? 1 : 0, memory64: memory64 ? 1 : 0 });
})();

/**
 * Worker crash recovery. A dead compute worker is swapped out by the pool and
 * the failed decode is retried once, so only a toast is needed. A dead STORE
 * worker loses all keys and package bytes — recover by re-importing the
 * encrypted blobs from the session savegame (they are the only copy) and
 * locking every set again; resolvePasswords() then re-tries the session
 * passwords and prompts for any that are missing.
 */
worker.onCrash = (kind, message) => {
  perfLog('worker-crash', { kind, message: message.slice(0, 160) });
  if (kind === 'compute') {
    toast(`A worker hiccup was recovered automatically (${message})`);
    return;
  }
  void recoverStoreCrash(message);
};

async function recoverStoreCrash(message: string): Promise<void> {
  toast(`Processing worker crashed (${message}) — recovering, sets will need their password again`);
  let saved: Awaited<ReturnType<typeof getAllPackages>> = [];
  try {
    saved = await getAllPackages();
  } catch { /* savegame unreadable: drop everything below */ }
  const byFp = new Map(saved.map((s) => [s.fingerprint, s]));
  for (const pkg of packages) {
    const fp = packageFingerprints.get(pkg.id);
    const rec = fp ? byFp.get(fp) : undefined;
    if (rec && rec.blob) {
      try {
        const res = await worker.importPackage(pkg.id, rec.blob.slice(0));
        pkg.status = 'locked';
        pkg.count = res.count;
        pkg.names = [];
        pkg.fileNames = undefined;
        continue;
      } catch { /* fall through to removal */ }
    }
    // no recoverable blob (e.g. loose .jxl, in-memory only): drop the set
    await worker.removePackage(pkg.id).catch(() => undefined);
    await deletePackage(fp ?? '').catch(() => undefined);
    pkg.status = 'error';
    pkg.errorMessage = 'Lost after a worker crash — re-import the file';
  }
  openPasswords.clear(); // derived keys died with the old store worker
  mainView.renderPackageList();
  await resolvePasswords();
  mainView.renderPackageList();
}

const session = new SessionStore();

/**
 * Thumbnail choice per package fingerprint (sha256 of the encrypted bytes —
 * not sensitive). The package format stores only the thumbnail image, not
 * which entry it came from, so the chosen index is remembered here at export
 * time and applied when the file is imported later.
 */
const THUMB_KEY = 'jxlp-thumb-v1';
function readThumbMap(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(THUMB_KEY) || '{}') as Record<string, number>;
  } catch {
    return {};
  }
}
function rememberThumb(fp: string, index: number): void {
  try {
    const m = readThumbMap();
    m[fp] = index;
    localStorage.setItem(THUMB_KEY, JSON.stringify(m));
  } catch { /* storage blocked: thumbnail falls back to first image */ }
}
const packages: PackageView[] = [];
let packageSeq = 0;
let activeView: 'main' | 'encrypt' | 'export' | 'settings' = 'main';
/** sha256 of file bytes -> packageId, so identical files are not listed twice. */
const fingerprints = new Map<string, string>();
/** packageId -> sha256, for session-record updates/removal. */
const packageFingerprints = new Map<string, string>();
/** packageId -> password bytes that opened it (memory only, for Edit Set password reuse). */
const openPasswords = new Map<string, Uint8Array>();
/** Folders in the packages list + packageId -> folderId membership (persisted in the savegame). */
const folders: FolderView[] = [];
let folderSeq = 0;
const folderOfPkg = new Map<string, string>();

/** "Current image as Thumbnail" savegame: fingerprint -> base64(nonce‖cipher), cipher encrypted with the set's own key. */
const curThumbByFp = new Map<string, string>();
const curThumbTimers = new Map<string, ReturnType<typeof setTimeout>>();

function toB64(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const b = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
  return b;
}

/** Debounced persist of the currently shown image as the set's encrypted thumbnail. */
function queueSaveCurrentThumb(pkg: PackageView, index: number): void {
  const prev = curThumbTimers.get(pkg.id);
  if (prev) clearTimeout(prev);
  curThumbTimers.set(pkg.id, setTimeout(() => {
    curThumbTimers.delete(pkg.id);
    void (async () => {
      const fp = packageFingerprints.get(pkg.id);
      if (!fp) return;
      try {
        const { nonce, cipher } = await worker.saveCurrentThumb(pkg.id, index);
        const combined = new Uint8Array(nonce.byteLength + cipher.byteLength);
        combined.set(new Uint8Array(nonce), 0);
        combined.set(new Uint8Array(cipher), nonce.byteLength);
        curThumbByFp.set(fp, toB64(combined.buffer));
        persistMeta(pkg);
      } catch { /* locked or failed — skip this one */ }
    })();
  }, 400));
}

/** Whether "Current image as Thumbnail" is enabled (same savegame key the main view uses). */
function dynamicThumbsEnabled(): boolean {
  try { return localStorage.getItem('jxlp-thumb-current') === '1'; } catch { return false; }
}

/**
 * If dynamic thumbnails are OFF, delete all persisted current-image thumbnails
 * from the savegame (the sets themselves stay). Runs at startup — the reliable
 * point — because async IndexedDB writes during pagehide are not guaranteed.
 * Mid-session toggling never deletes: the saved thumbs are kept so switching the
 * setting back on does not need to re-create them.
 */
async function purgeSavedThumbsIfDisabled(): Promise<void> {
  if (dynamicThumbsEnabled()) return;
  try {
    const all = await getAllPackages();
    for (const { fingerprint: fp, meta } of all) {
      if (meta.curThumb) {
        curThumbByFp.delete(fp);
        await putMeta({ ...meta, curThumb: undefined });
      }
    }
  } catch { /* storage blocked — nothing to purge */ }
}

/**
 * Dynamic-thumbnail refresh for one set (feature on): use the persisted
 * savegame thumb if there is one, otherwise build it right now from the set's
 * last-viewed image (tiny JXL encrypted with the set's key), save it, and show
 * it. `delayMs` staggers the worker jobs so they run at the LOWEST priority —
 * after navigation/viewport work.
 */
function refreshDynamicThumb(pkg: PackageView, delayMs = 0): void {
  if (!dynamicThumbsEnabled()) return;
  setTimeout(() => {
    void (async () => {
      try {
        const fp = packageFingerprints.get(pkg.id);
        let b64 = fp ? curThumbByFp.get(fp) : undefined;
        if (!b64) {
          const idx = mainView.getLastIndex(pkg.id);
          const { nonce, cipher } = await worker.saveCurrentThumb(pkg.id, idx);
          const combined = new Uint8Array(nonce.byteLength + cipher.byteLength);
          combined.set(new Uint8Array(nonce), 0);
          combined.set(new Uint8Array(cipher), nonce.byteLength);
          b64 = toB64(combined.buffer);
          if (fp) {
            curThumbByFp.set(fp, b64);
            persistMeta(pkg);
          }
        }
        const raw = fromB64(b64);
        const img = await worker.loadCurrentThumb(pkg.id, raw.slice(0, 24).buffer as ArrayBuffer, raw.slice(24).buffer as ArrayBuffer);
        mainView.showCurrentThumb(pkg.id, img);
      } catch { /* locked/failed — ignore */ }
    })();
  }, delayMs);
}
/** Set during startup restore: the set that was selected last session. */
let pendingSelectedId: string | null = null;

/** Persist metadata (count/position/selection) for a package — never the blob again. Debounced: rapid navigation coalesces into one write. */
const metaTimers = new Map<string, ReturnType<typeof setTimeout>>();
function persistMeta(pkg: PackageView): void {
  const fp = packageFingerprints.get(pkg.id);
  if (!fp) return;
  const prev = metaTimers.get(pkg.id);
  if (prev) clearTimeout(prev);
  metaTimers.set(pkg.id, setTimeout(() => {
    metaTimers.delete(pkg.id);
    void putMeta({
      fingerprint: fp,
      fileName: pkg.fileName,
      count: pkg.count,
      lastIndex: mainView.getLastIndex(pkg.id),
      selected: mainView.isSelected(pkg.id),
      savedAt: Date.now(),
      thumbIndex: thumbIndexByPkg.get(pkg.id),
      size: sizesByPkg.get(pkg.id),
      createdAt: pkg.createdAt,
      curThumb: curThumbByFp.get(fp),
      folderId: folderOfPkg.get(pkg.id) ?? null,
    });
  }, 250));
}

let mainView: MainView;
let encryptView: EncryptView;
let exportSetView: ExportSetView;
let settingsView: SettingsView;
let filePicker: HTMLInputElement;

// flush pending savegame metadata writes before the tab closes, and when
// served by the shippable local server (Start.bat) tell it to shut down.
// The server waits a few seconds and cancels if a new page load arrives,
// so a plain reload does not kill it. Sent on both pagehide and beforeunload
// because browsers differ in which one fires on tab close.
const shutdownBeacon = () => {
  if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    try {
      navigator.sendBeacon('/__shutdown');
    } catch { /* not the shippable server: ignore */ }
  }
};
window.addEventListener('pagehide', shutdownBeacon);
window.addEventListener('beforeunload', shutdownBeacon);
window.addEventListener('pagehide', () => {
  for (const [id, timer] of metaTimers) {
    clearTimeout(timer);
    metaTimers.delete(id);
    const pkg = packages.find((p) => p.id === id);
    if (pkg) {
      const fp = packageFingerprints.get(id);
      if (fp) {
        void putMeta({
          fingerprint: fp,
          fileName: pkg.fileName,
          count: pkg.count,
          lastIndex: mainView.getLastIndex(id),
          selected: mainView.isSelected(id),
          savedAt: Date.now(),
          thumbIndex: thumbIndexByPkg.get(id),
          size: sizesByPkg.get(id),
          createdAt: pkg.createdAt,
          curThumb: curThumbByFp.get(fp),
        });
      }
    }
  }
});

function showView(name: 'main' | 'encrypt' | 'export' | 'settings'): void {
  activeView = name;
  mainView.root.classList.toggle('hidden', name !== 'main');
  encryptView.root.classList.toggle('hidden', name !== 'encrypt');
  exportSetView.root.classList.toggle('hidden', name !== 'export');
  settingsView.root.classList.toggle('hidden', name !== 'settings');
  if (name === 'main') mainView.resumePrefetch();
  if (name === 'settings') settingsView.refresh();
}

/** Import .jxlp packages and loose .jxl files, then resolve passwords. fileHandles maps file name -> FileSystemFileHandle when the browser provided one. Returns true when the import was cancelled via the pop-up's X ("Yes"). */
async function importFiles(files: File[], fileHandles?: Map<string, unknown>, folderId?: string, folderIdForFile?: (file: File) => string | undefined): Promise<boolean> {
  const fresh: PackageView[] = [];
  let done = 0;
  // cancel via the pop-up's X: "Yes" aborts everything (even already-loaded
  // sets are discarded), "No" goes back to the progress pop-up and the import
  // continues. While the question is open the loop pauses (`asking` + waiters);
  // `asking` also prevents stacking a second confirm pop-up on re-click.
  const cancelState = { stop: false, asking: false };
  const pauseWaiters: Array<() => void> = [];
  const waitWhilePaused = (): Promise<void> =>
    new Promise((resolve) => {
      if (!cancelState.asking || cancelState.stop) resolve();
      else pauseWaiters.push(resolve);
    });
  progressOpen(folderId ? 'Importing folder…' : 'Importing sets…', () => {
    if (cancelState.asking) return;
    cancelState.asking = true;
    void (async () => {
      const choice = await choiceDialog('Cancel import?', 'Are you sure you want to cancel?', ['Yes', 'No'], false);
      cancelState.asking = false;
      for (const w of pauseWaiters.splice(0)) w(); // wake the paused loop
      if (choice !== 0) return; // "No" / Escape / backdrop — back to the progress pop-up, import continues
      cancelState.stop = true;
      progressSet(done, files.length, 'Cancelling…');
    })();
  });
  try {
  for (const file of files) {
    if (cancelState.stop) break;
    await waitWhilePaused(); // freeze while the cancel question is open
    if (cancelState.stop) break;
    progressSet(done, files.length, `${done}/${files.length}: ${file.name}`);
    done++;
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.jxlp') && !lower.endsWith('.jxl')) {
      toast(`Skipped "${file.name}" (not a .jxlp or .jxl file)`);
      continue;
    }
    const raw = await file.arrayBuffer();
    // dedupe: an identical file (same content) is never added twice
    const { hex: fp } = await worker.fingerprint(raw);
    if (fingerprints.has(fp)) {
      toast(`"${file.name}" is already in the list`);
      continue;
    }
    const id = `pkg-${++packageSeq}`;
    fingerprints.set(fp, id);
    packageFingerprints.set(id, fp);
    if (lower.endsWith('.jxlp')) {
      try {
        const res = await worker.importPackage(id, raw);
        const pkg: PackageView = { id, fileName: file.name, status: 'locked', count: res.count, names: [], size: file.size, addedAt: Date.now(), createdAt: file.lastModified };
        packages.push(pkg);
        fresh.push(pkg);
        const fid = folderIdForFile?.(file) ?? folderId;
        if (fid) folderOfPkg.set(id, fid);
        const handle = fileHandles?.get(file.name);
        if (handle) handles.set(id, handle);
        // session savegame: encrypted bytes only — password is still required later
        if (await savePackageBlob(fp, raw, handle)) {
          const savedThumb = Math.min(readThumbMap()[fp] ?? 0, Math.max(0, res.count - 1));
          if (savedThumb > 0) thumbIndexByPkg.set(id, savedThumb);
          await putMeta({ fingerprint: fp, fileName: file.name, count: res.count, lastIndex: 0, selected: false, savedAt: Date.now(), size: file.size, thumbIndex: savedThumb, createdAt: file.lastModified, curThumb: curThumbByFp.get(fp), folderId: fid ?? null });
        } else {
          toast(`Could not save "${file.name}" to this browser's session — keep the .jxlp file, the set will not be restored on next start`, 6000);
        }
      } catch (err) {
        const e = err as Error & { code?: string };
        if (e.code === 'malformed') {
          packages.push({ id, fileName: file.name, status: 'error', count: 0, names: [], errorMessage: 'Malformed package', size: file.size, addedAt: Date.now(), createdAt: file.lastModified });
          toast(`"${file.name}" is corrupt — malformed package`);
        } else {
          packages.push({ id, fileName: file.name, status: 'error', count: 0, names: [], errorMessage: e.message, size: file.size, addedAt: Date.now(), createdAt: file.lastModified });
        }
      }
    } else {
      // loose JXL: wrap into an in-memory read-only single-image package
      await worker.wrapLoose(id, raw);
      packages.push({ id, fileName: file.name, status: 'open', count: 1, names: [file.name], readOnly: true, size: raw.byteLength, addedAt: Date.now(), createdAt: file.lastModified });
      const fid = folderIdForFile?.(file) ?? folderId;
      if (fid) folderOfPkg.set(id, fid);
      fresh.push(packages[packages.length - 1]);
    }
  }
  } finally {
    progressClose();
  }
  // "Yes" — discard even the sets that were already loaded in this import
  if (cancelState.stop) {
    for (const pkg of fresh) await removePackage(pkg);
  }
  mainView.renderPackageList();
  await resolvePasswords();
  mainView.renderPackageList();
  // auto-select the first newly opened package (selectOnly also records the
  // selection so the savegame restores this set as the selected one)
  const firstOpen = fresh.find((p) => p.status === 'open');
  if (firstOpen && !cancelState.stop) {
    mainView.selectOnly(firstOpen);
  }
  return cancelState.stop;
}

/**
 * Try-then-prompt flow: every session password is tried against all locked
 * packages; each newly entered password is tried against all still-locked
 * ones; packages that fail get a brief "wrong password, skipped" indicator.
 * Cancelled packages stay listed but locked. Corrupt packages never prompt.
 */
async function resolvePasswords(): Promise<void> {
  const tryAll = async (pw: Password): Promise<void> => {
    // unlock the set that should be displayed FIRST, so its Argon2id does not
    // queue behind every other set's. Remaining sets unlock with limited
    // concurrency (4) — sequential awaits made big folders sit "locked" for a
    // long time; the worker interleaves the async KDF calls anyway
    const ordered = [...packages].sort((a, b) => (b.id === pendingSelectedId ? 1 : 0) - (a.id === pendingSelectedId ? 1 : 0));
    let unlockIdx = 0;
    const runOne = async (pkg: PackageView): Promise<void> => {
      try {
        const res = await worker.tryPassword(pkg.id, pw.bytes);
        pkg.status = 'open';
        pkg.count = res.entries.length;
        pkg.names = res.entries.map((e) => e.name);
        pkg.fileNames = res.entries.map((e) => e.fileName);
        pkg.codecs = res.entries.map((e) => e.codec);
        pkg.byteLengths = res.entries.map((e) => e.byteLength);
        openPasswords.set(pkg.id, new Uint8Array(pw.bytes));
        persistMeta(pkg);
        refreshDynamicThumb(pkg, (unlockIdx++) * 150); // staggered: lowest worker priority
        if (pkg.id === pendingSelectedId) {
          pendingSelectedId = null;
          mainView.selectOnly(pkg); // restore selection + last viewed image
        }
      } catch (err) {
        const e = err as Error & { code?: string };
        if (e.code === 'auth') {
          mainView.flashWrongPassword(pkg);
        } else if (e.code === 'malformed') {
          pkg.status = 'error';
          pkg.errorMessage = 'Malformed package';
        } else {
          // transient error (e.g. KDF out of memory under load) — must not be
          // swallowed silently, or the prompt loop looks like a wrong password
          perfLog('tryPassword-error', { pkg: pkg.id, msg: String(e?.message ?? e).slice(0, 160) });
          mainView.flashWrongPassword(pkg);
        }
      }
    };
    // limited-concurrency pool: pendingSelectedId first, then up to 4 in flight
    const todo = ordered.filter((p) => p.status === 'locked');
    const CONC = 4;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(CONC, todo.length) }, async () => {
      while (cursor < todo.length) {
        const pkg = todo[cursor++];
        await runOne(pkg);
      }
    });
    await Promise.all(workers);
  };

  for (const pw of session.getPasswords()) {
    await tryAll(pw);
  }

  for (;;) {
    const locked = packages.filter((p) => p.status === 'locked');
    if (locked.length === 0) break;
    const input = await promptPassword(
      locked.length === 1 ? `Password for "${locked[0].fileName}"` : `Password for ${locked.length} locked packages`,
    );
    if (input === null) break; // cancelled ones stay locked
    const pw = new Password(input);
    session.addPassword(pw);
    await tryAll(pw);
  }
  mainView.renderPackageList();
}

/** Unlock a single locked package clicked in the overview. */
async function unlockPackage(pkg: PackageView): Promise<void> {
  for (const pw of session.getPasswords()) {
    if (pkg.status !== 'locked') return;
    try {
      const res = await worker.tryPassword(pkg.id, pw.bytes);
      pkg.status = 'open';
      pkg.count = res.entries.length;
      pkg.names = res.entries.map((e) => e.name);
      pkg.fileNames = res.entries.map((e) => e.fileName);
      pkg.codecs = res.entries.map((e) => e.codec);
      pkg.byteLengths = res.entries.map((e) => e.byteLength);
      persistMeta(pkg);
      refreshDynamicThumb(pkg);
      mainView.renderPackageList();
      if (pkg.id === pendingSelectedId) {
        pendingSelectedId = null;
        mainView.selectOnly(pkg); // restores selection + last viewed image
      } else {
        await mainView.showPackage(pkg);
      }
      return;
    } catch (err) {
      const e = err as Error & { code?: string };
      if (e.code === 'malformed') {
        pkg.status = 'error';
        pkg.errorMessage = 'Malformed package';
        mainView.renderPackageList();
        return;
      }
      if (e.code !== 'auth') {
        perfLog('tryPassword-error', { pkg: pkg.id, msg: String(e?.message ?? e).slice(0, 160) });
      }
      // auth failure: keep locked, fall through to prompt
    }
  }
  const input = await promptPassword(`Password for "${pkg.fileName}"`);
  if (input === null) return;
  const pw = new Password(input);
  session.addPassword(pw);
  try {
    const res = await worker.tryPassword(pkg.id, pw.bytes);
    pkg.status = 'open';
    pkg.count = res.entries.length;
    pkg.names = res.entries.map((e) => e.name);
    pkg.fileNames = res.entries.map((e) => e.fileName);
    pkg.codecs = res.entries.map((e) => e.codec);
    pkg.byteLengths = res.entries.map((e) => e.byteLength);
    persistMeta(pkg);
    mainView.renderPackageList();
    if (pkg.id === pendingSelectedId) {
      pendingSelectedId = null;
      mainView.selectOnly(pkg);
    } else {
      await mainView.showPackage(pkg);
    }
  } catch (err) {
    const e = err as Error & { code?: string };
    if (e.code === 'malformed') {
      pkg.status = 'error';
      pkg.errorMessage = 'Malformed package';
    } else {
      if (e.code !== 'auth') {
        perfLog('tryPassword-error', { pkg: pkg.id, msg: String(e?.message ?? e).slice(0, 160) });
      }
      mainView.flashWrongPassword(pkg);
    }
    mainView.renderPackageList();
  }
}

/** Remove a set from the current list and wipe its data from memory. */
async function removePackage(pkg: PackageView): Promise<void> {
  const idx = packages.indexOf(pkg);
  if (idx < 0) return;
  packages.splice(idx, 1);
  for (const [fp, id] of fingerprints) {
    if (id === pkg.id) {
      fingerprints.delete(fp); // re-import becomes possible again
      curThumbByFp.delete(fp); // the persisted thumbnail goes away with the set
      void deletePackage(fp); // also drop from the session savegame
    }
  }
  packageFingerprints.delete(pkg.id);
  openPasswords.delete(pkg.id);
  handles.delete(pkg.id);
  sizesByPkg.delete(pkg.id);
  folderOfPkg.delete(pkg.id);
  await worker.removePackage(pkg.id); // zeroizes the key, drops package bytes
  mainView.removePackageData(pkg.id); // purges viewer cache + remembered position
  mainView.renderPackageList();
  toast(`Removed "${pkg.fileName}"`);
}

/** Create a folder in the packages list (persisted in the savegame). */
async function createFolder(): Promise<void> {
  const name = await promptText('Folder name', 'New folder');
  if (name === null) return;
  const id = `fld-${++folderSeq}`;
  const folder: FolderView = { id, name: name.trim() || 'New folder', collapsed: false };
  folders.push(folder);
  await putFolder({ id, name: folder.name, collapsed: false });
  mainView.renderPackageList();
}

/** Delete a folder AND its subfolders AND every set inside them (sets removed like via their own Remove). */
async function deleteFolder(folder: FolderView): Promise<void> {
  // collect the folder and all descendant folders
  const subtree = new Set<string>([folder.id]);
  for (let changed = true; changed;) {
    changed = false;
    for (const f of folders) {
      if (f.parentId && subtree.has(f.parentId) && !subtree.has(f.id)) {
        subtree.add(f.id);
        changed = true;
      }
    }
  }
  const members = packages.filter((p) => { const f = folderOfPkg.get(p.id); return f && subtree.has(f); });
  const subCount = subtree.size - 1;
  const msg = members.length > 0 || subCount > 0
    ? `Delete folder${subCount > 0 ? ' and its subfolders' : ''} and ${members.length} set${members.length === 1 ? '' : 's'}? The sets are removed from the app (savegame records too) — keep the .jxlp files if you want them back.`
    : 'Delete this empty folder?';
  if (!(await confirmDialog(msg, 'Delete'))) return;
  for (const pkg of members) await removePackage(pkg);
  for (const id of subtree) {
    const i = folders.findIndex((f) => f.id === id);
    if (i >= 0) folders.splice(i, 1);
    await deleteFolderRecord(id);
  }
  mainView.renderPackageList();
  toast('Deleted folder');
}

/** Assign (or unassign, folderId = null) a set to a folder; persisted with the set's meta. */
function assignFolder(pkgId: string, folderId: string | null): void {
  if (folderId) folderOfPkg.set(pkgId, folderId);
  else folderOfPkg.delete(pkgId);
  const pkg = packages.find((p) => p.id === pkgId);
  if (pkg) persistMeta(pkg);
  mainView.renderPackageList();
}

/** Toggle a folder's collapsed state (persisted). */
async function toggleFolder(folder: FolderView): Promise<void> {
  folder.collapsed = !folder.collapsed;
  await putFolder({ id: folder.id, name: folder.name, collapsed: folder.collapsed });
  mainView.renderPackageList();
}

/** Create the folder tree mirroring the dropped/picked directory and import all its .jxlp files (shared by drop + picker). */
async function importFolderAsFolder(rootName: string, files: CollectedFile[]): Promise<void> {
  const { folders: tree, folderIdOfFile } = buildFolderTree(rootName, files, () => `fld-${++folderSeq}`);
  for (const f of tree) {
    const folder: FolderView = { id: f.id, name: f.name, collapsed: false, parentId: f.parentId };
    folders.push(folder);
    await putFolder({ id: f.id, name: f.name, collapsed: false, parentId: f.parentId });
  }
  const cancelled = await importFiles(files.map((c) => c.file), undefined, undefined, (file) => folderIdOfFile.get(file));
  if (cancelled) {
    // "Yes" discarded all imported sets — remove the folder tree this import
    // created (subfolders included), otherwise empty folders would remain
    for (const f of tree) {
      const i = folders.findIndex((x) => x.id === f.id);
      if (i >= 0) folders.splice(i, 1);
      await deleteFolderRecord(f.id);
    }
    mainView.renderPackageList();
    toast('Import cancelled — all loaded sets and folders were discarded');
    return;
  }
  mainView.renderPackageList();
  toast(`Folder "${rootName}": added ${files.length} set${files.length === 1 ? '' : 's'}${tree.length > 1 ? ` in ${tree.length} (sub)folders` : ''}`);
}

/** File > Import Folder: directory picker (File System Access API) with a webkitdirectory input fallback. */
async function openFolderPicker(): Promise<void> {
  const w = window as unknown as { showDirectoryPicker?: () => Promise<DirHandleLike> };
  if (w.showDirectoryPicker && !navigator.webdriver) {
    let handle: DirHandleLike;
    try {
      handle = await w.showDirectoryPicker();
    } catch {
      return; // cancelled
    }
    const { rootName, files } = await collectPackageFilesFromDirHandle(handle);
    if (files.length === 0) {
      toast(`No image sets (.jxlp) found in "${rootName}"`);
      return;
    }
    await importFolderAsFolder(rootName, files);
    return;
  }
  // fallback: hidden <input type=file webkitdirectory>
  const input = document.createElement('input');
  input.type = 'file';
  input.setAttribute('webkitdirectory', '');
  input.style.display = 'none';
  input.addEventListener('change', () => {
    const all = Array.from(input.files ?? []);
    const { rootName, files } = packageFilesFromDirectoryInput(all);
    if (files.length > 0) void importFolderAsFolder(rootName, files);
    input.remove();
  });
  document.body.append(input);
  input.click();
}

/** packageId -> index of the entry the stored thumbnail was made from. */
const thumbIndexByPkg = new Map<string, number>();
/** packageId -> FileSystemFileHandle of the original file (when the browser API provided one). */
const handles = new Map<string, unknown>();

const JXLP_TYPE = [{ description: 'JXL Package', accept: { 'application/octet-stream': ['.jxlp'] } }];
/** packageId -> original file size in bytes (for Refresh mismatch warnings). */
const sizesByPkg = new Map<string, number>();

/**
 * Re-read the original .jxlp from disk (picker opens at the remembered file
 * name) and hot-swap the loaded package. Called from the context-menu Refresh.
 */
async function refreshPackage(pkg: PackageView): Promise<void> {
  // best path: we kept the original file's handle -> re-read that exact file
  const handle = handles.get(pkg.id) as { getFile: () => Promise<File>; queryPermission?: (o: unknown) => Promise<string>; requestPermission?: (o: unknown) => Promise<string> } | undefined;
  if (handle) {
    try {
      if (handle.queryPermission && (await handle.queryPermission({ mode: 'read' })) !== 'granted') {
        if (!handle.requestPermission || (await handle.requestPermission({ mode: 'read' })) !== 'granted') return;
      }
      await refreshPackageFromFile(pkg, await handle.getFile());
      return;
    } catch {
      handles.delete(pkg.id); // stale handle -> fall through to picker
    }
  }
  const w = window as unknown as { showOpenFilePicker?: (opts: unknown) => Promise<unknown[]> };
  if (w.showOpenFilePicker) {
    let handles: unknown[];
    try {
      handles = await w.showOpenFilePicker({ suggestedName: pkg.fileName, types: JXLP_TYPE, multiple: false });
    } catch {
      return; // cancelled
    }
    const h = handles[0] as { getFile: () => Promise<File> } | undefined;
    if (!h) return;
    const file = await h.getFile();
    await refreshPackageFromFile(pkg, file);
    return;
  }
  // Fallback for browsers without the File System Access API (e.g. some Brave
  // configs): plain file input, re-pick the same .jxlp and it hot-swaps.
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.jxlp';
  input.className = 'hidden';
  input.addEventListener('change', () => {
    const f = input.files?.[0];
    if (f) void refreshPackageFromFile(pkg, f);
    input.remove();
  });
  document.body.append(input);
  input.click();
  toast(`Pick "${pkg.fileName}" again to refresh it`);
}

async function refreshPackageFromFile(pkg: PackageView, file: File): Promise<void> {
  if (file.name !== pkg.fileName) {
    toast(`"${file.name}" does not match "${pkg.fileName}" — use Import for a different file`);
    return;
  }
  const recordedSize = sizesByPkg.get(pkg.id);
  if (recordedSize !== undefined && file.size !== recordedSize) {
    toast(`Warning: picked file is ${(file.size / 1024).toFixed(0)} KB but the recorded "${pkg.fileName}" was ${(recordedSize / 1024).toFixed(0)} KB — possible wrong folder`);
  }
  const raw = await file.arrayBuffer();
  const { hex: newFp } = await worker.fingerprint(raw);
  if (newFp === packageFingerprints.get(pkg.id)) {
    toast(`"${pkg.fileName}" is already up to date`);
    return;
  }
  await replacePackageWithBytes(pkg, raw, thumbIndexByPkg.get(pkg.id) ?? 0);
  toast(`Refreshed "${pkg.fileName}" from disk`);
}

/**
 * Hot-swap the loaded package with new bytes: stays open with the same
 * password and position, caches purged, savegame record replaced.
 */
async function replacePackageWithBytes(pkg: PackageView, buffer: ArrayBuffer, thumbIndex: number): Promise<void> {
  const oldFp = packageFingerprints.get(pkg.id) ?? null;
  const pwBytes = openPasswords.get(pkg.id) ?? null;
  const wasSelected = mainView.isSelected(pkg.id);
  const lastIndex = mainView.getLastIndex(pkg.id);
  const idx = packages.indexOf(pkg);
  const { hex: newFp } = await worker.fingerprint(buffer);
  mainView.removePackageData(pkg.id);
  await worker.removePackage(pkg.id);
  if (idx >= 0) packages.splice(idx, 1);
  fingerprints.delete(oldFp ?? '');
  packageFingerprints.delete(pkg.id);
  openPasswords.delete(pkg.id);
  if (oldFp) {
    await deletePackage(oldFp); // drop the old savegame record
    const oldThumb = curThumbByFp.get(oldFp);
    curThumbByFp.delete(oldFp);
    if (oldThumb) curThumbByFp.set(newFp, oldThumb); // keep the persisted thumbnail across Refresh
  }
  const id = pkg.id;
  const handle = handles.get(id);
  sizesByPkg.set(id, buffer.byteLength);
  fingerprints.set(newFp, id);
  packageFingerprints.set(id, newFp);
  const res = await worker.importPackage(id, buffer);
  const npkg: PackageView = { id, fileName: pkg.fileName, status: 'locked', count: res.count, names: [], size: buffer.byteLength, addedAt: pkg.addedAt ?? Date.now(), createdAt: pkg.createdAt ?? Date.now() };
  if (idx >= 0) packages.splice(idx, 0, npkg);
  else packages.push(npkg);
  await savePackageBlob(newFp, buffer, handle);
  if (pwBytes) {
    try {
      const opened = await worker.tryPassword(id, pwBytes);
      npkg.status = 'open';
      npkg.count = opened.entries.length;
      npkg.names = opened.entries.map((e) => e.name);
      npkg.fileNames = opened.entries.map((e) => e.fileName);
      npkg.codecs = opened.entries.map((e) => e.codec);
      npkg.byteLengths = opened.entries.map((e) => e.byteLength);
      await putMeta({ fingerprint: newFp, fileName: npkg.fileName, count: npkg.count, lastIndex, selected: wasSelected, savedAt: Date.now(), thumbIndex, size: buffer.byteLength, createdAt: npkg.createdAt, curThumb: curThumbByFp.get(newFp) });
    } catch {
      /* fall back to locked; user re-enters password */
    }
  }
  thumbIndexByPkg.set(id, thumbIndex);
  mainView.setLastIndex(id, Math.min(lastIndex, Math.max(0, npkg.count - 1)));
  mainView.renderPackageList();
  if (wasSelected && npkg.status === 'open') await mainView.showPackage(npkg);
  toast(`Updated "${pkg.fileName}" — set reloaded`);
}

function setupFilePicker(): void {
  filePicker = document.createElement('input');
  filePicker.type = 'file';
  filePicker.multiple = true;
  filePicker.accept = '.jxlp,.jxl';
  filePicker.className = 'hidden';
  filePicker.addEventListener('change', () => {
    if (filePicker.files) void importFiles(Array.from(filePicker.files));
    filePicker.value = '';
  });
  document.body.append(filePicker);
}

function setupDrop(): void {
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (activeView !== 'main') return;
    const dt = e.dataTransfer;
    if (!dt) return;
    // dropped FOLDERS: walk them recursively, import every .jxlp inside as a new
    // folder; a folder without any set is ignored entirely
    const dirEntries: EntryLike[] = [];
    for (const item of Array.from(dt.items ?? [])) {
      const entry = (item as unknown as { webkitGetAsEntry?: () => EntryLike | null }).webkitGetAsEntry?.();
      if (entry?.isDirectory) dirEntries.push(entry);
    }
    for (const entry of dirEntries) {
      void (async () => {
        const { rootName, files } = await collectPackageFilesFromFolder(entry);
        if (files.length > 0) await importFolderAsFolder(rootName, files);
      })();
    }
    const files = dt.files;
    if (files && files.length > 0) {
      // when folders were dropped, dt.files also contains the directory entries
      // themselves — only import real package files
      const pkgs = Array.from(files).filter((f) => dirEntries.length === 0 || /\.jxlp$|\.jxl$/i.test(f.name));
      if (pkgs.length === 0) return;
      // keep file handles when the browser provides them (drag&drop exposes them)
      const handlesByName = new Map<string, unknown>();
      for (const item of Array.from(dt.items ?? [])) {
        const h = (item as unknown as { getAsFileSystemHandle?: () => unknown }).getAsFileSystemHandle?.();
        const f = item.getAsFile();
        if (h && f) handlesByName.set(f.name, h);
      }
      void importFiles(pkgs, handlesByName.size > 0 ? handlesByName : undefined);
    }
  });
}

/** Import via the File System Access API when available (keeps handles to the original files), else the plain input. Under automation (navigator.webdriver) the plain input is used so tests can drive the chooser. */
async function openFilesWithHandles(): Promise<void> {
  const w = window as unknown as { showOpenFilePicker?: (opts: unknown) => Promise<unknown[]> };
  if (!w.showOpenFilePicker || navigator.webdriver) {
    filePicker.click();
    return;
  }
  let picked: unknown[];
  try {
    picked = await w.showOpenFilePicker({ multiple: true, types: [{ description: 'JXL Package / JXL image', accept: { 'application/octet-stream': ['.jxlp', '.jxl'] } }] });
  } catch {
    return; // cancelled
  }
  const files: File[] = [];
  const handlesByName = new Map<string, unknown>();
  for (const h of picked) {
    const handle = h as { getFile: () => Promise<File> };
    const f = await handle.getFile();
    files.push(f);
    handlesByName.set(f.name, h);
  }
  if (files.length > 0) await importFiles(files, handlesByName);
}

mainView = new MainView({
  worker,
  packages,
  folders,
  folderOfPkg: (pkgId) => folderOfPkg.get(pkgId) ?? null,
  onCreateFolder: () => void createFolder(),
  onDeleteFolder: (f) => void deleteFolder(f),
  onToggleFolder: (f) => void toggleFolder(f),
  onAssignFolder: (pkgId, folderId) => assignFolder(pkgId, folderId),
  isActive: () => activeView === 'main',
  onOpenFiles: () => void openFilesWithHandles(),
  onImportFolder: () => void openFolderPicker(),
  onEncrypt: () => {
    encryptView.reset(); // never carry a previous selection into a new export
    showView('encrypt');
  },
  onEditSet: (pkg) => {
    encryptView.openForEdit({ packageId: pkg.id, fileName: pkg.fileName, count: pkg.count, names: pkg.names, fileNames: pkg.fileNames, codecs: pkg.codecs, byteLengths: pkg.byteLengths, thumbIndex: thumbIndexByPkg.get(pkg.id) ?? 0 });
    showView('encrypt');
  },
  onRefreshPackage: (pkg) => void refreshPackage(pkg),
  onExport: () => {
    exportSetView.reset();
    showView('export');
  },
  onSettings: () => showView('settings'),
  onSelectPackage: (pkg) => persistMeta(pkg),
  onImageShown: (pkgId) => {
    const pkg = packages.find((p) => p.id === pkgId);
    if (pkg) persistMeta(pkg);
  },
  onCurrentThumbSave: (pkgId, index) => {
    const pkg = packages.find((p) => p.id === pkgId);
    if (pkg) queueSaveCurrentThumb(pkg, index);
  },
  onThumbModeChanged: (enabled) => {
    // toggled ON mid-session: update ALL open sets — staggered so these
    // low-priority worker jobs run after any navigation/viewport work
    if (!enabled) return;
    let i = 0;
    for (const pkg of packages) {
      if (pkg.status === 'open') refreshDynamicThumb(pkg, (i++) * 150);
    }
  },
  onUnlockPackage: (pkg) => void unlockPackage(pkg),
  onRemovePackage: (pkg) => void removePackage(pkg),
  onExportPackages: (pkgs) => {
    showView('export');
    exportSetView.loadPackages(pkgs);
  },
});

encryptView = new EncryptView({
  worker,
  isActive: () => activeView === 'encrypt',
  onBack: () => showView('main'),
  getEditPassword: (packageId) => {
    const pw = openPasswords.get(packageId);
    return pw ? new Uint8Array(pw) : null;
  },
  onPackageExported: (buffer, thumbIndex) => {
    void worker.fingerprint(buffer).then(({ hex }) => rememberThumb(hex, thumbIndex)).catch(() => undefined);
  },
});

exportSetView = new ExportSetView({
  worker,
  isActive: () => activeView === 'export',
  onBack: () => showView('main'),
});

settingsView = new SettingsView({
  worker,
  isActive: () => activeView === 'settings',
  onBack: () => showView('main'),
  onWebGpuChanged: () => void mainView.applyRendererPreference(),
  onEncoder64Changed: () => encryptView.refreshEncoderHints(),
});


/**
 * Restore the previous session: every saved package comes back as a LOCKED
 * entry (encrypted bytes were persisted, but the password was not — the user
 * enters it again on click). The last viewed image and the selected set are
 * remembered and applied once that set is unlocked.
 */
async function restoreSession(): Promise<void> {
  const saved = (await getAllPackages()).sort((a, b) => a.meta.savedAt - b.meta.savedAt);
  perfLog('session-restore', { saved: saved.length, bytes: saved.reduce((s, r) => s + (r.blob?.byteLength ?? 0), 0) });
  for (const f of await getAllFolders()) {
    folders.push({ id: f.id, name: f.name, collapsed: f.collapsed, parentId: f.parentId ?? null });
    folderSeq = Math.max(folderSeq, Number(f.id.replace('fld-', '')) || 0);
  }
  for (const { fingerprint: fp, meta, blob, handle } of saved) {
    if (fingerprints.has(fp)) continue;
    const id = `pkg-${++packageSeq}`;
    fingerprints.set(fp, id);
    packageFingerprints.set(id, fp);
    if (handle) handles.set(id, handle);
    if (meta.folderId && folders.some((f) => f.id === meta.folderId)) folderOfPkg.set(id, meta.folderId);
    if (typeof meta.size === 'number') sizesByPkg.set(id, meta.size);
    if (meta.curThumb && dynamicThumbsEnabled()) curThumbByFp.set(fp, meta.curThumb);
    try {
      const res = await worker.importPackage(id, blob);
      const pkg: PackageView = { id, fileName: meta.fileName, status: 'locked', count: res.count, names: [], size: meta.size, addedAt: meta.savedAt, createdAt: meta.createdAt ?? meta.savedAt };
      packages.push(pkg);
      mainView.setLastIndex(id, Math.min(meta.lastIndex, Math.max(0, res.count - 1)));
      if (typeof meta.thumbIndex === 'number') thumbIndexByPkg.set(id, meta.thumbIndex);
      if (meta.selected) {
        pendingSelectedId = id;
        mainView.markSelected(id);
      }
    } catch {
      await deletePackage(fp); // unreadable record: drop it
    }
  }
  mainView.renderPackageList();
  // ask for the password right away instead of waiting for a click
  await resolvePasswords();
}

app.append(mainView.root, encryptView.root, exportSetView.root, settingsView.root);
setupFilePicker();
setupDrop();
showView('main');
// startup: drop saved dynamic thumbs when the feature is off — BEFORE restoring,
// so a purged record can never be re-read into memory and re-saved later
void (async () => {
  await purgeSavedThumbsIfDisabled();
  await restoreSession();
})();
window.addEventListener('pagehide', () => { void purgeSavedThumbsIfDisabled(); }); // best-effort on close
