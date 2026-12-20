/**
 * Worker pool with a store/compute split to keep memory bounded on huge sets:
 *  - one "store" worker holds each raw package and key (package bytes exist
 *    exactly once; decrypting an entry is milliseconds),
 *  - K "compute" workers do the expensive JXL decode / encode / PNG work on
 *    buffers handed to them, in parallel, never seeing keys or structure.
 * getImage = store.decryptEntry -> compute.decodeImage (per-entry format
 * handler from the registry), routed to the least-busy compute worker.
 */
import { WorkerClient, type ImportResult, type OpenResult, type ImageResult, type BufferResult, type StoredEntryResult } from './worker-client.js';
import { perfLog } from './perflog.js';
import type { JxlEncodeOptions } from '../core/jxl.js';
import type { PackageImageInput } from '../core/package.js';

export class WorkerPool {
  private store: WorkerClient;
  private compute: WorkerClient[];
  private inFlight: number[];
  /**
   * Called when a worker dies. 'compute' workers are replaced transparently
   * (stateless decode/encode); 'store' holds keys + package bytes, so the
   * caller must re-import the encrypted blobs and re-unlock the sets.
   */
  onCrash: ((kind: 'store' | 'compute', message: string) => void) | null = null;

  constructor(count?: number) {
    // 1 store worker + compute workers. Compute workers = cores x 0.5, capped
    // at 4 (diminishing returns beyond that). NOTE: navigator.deviceMemory is
    // capped at 8 GB by browsers, so the old RAM-based rule (25% of RAM / 2 GB)
    // always evaluated to 0 and silently reduced the pool to a single compute
    // worker — with one worker, background prefetch and the foreground decode
    // share it and quick set switching stalls for seconds. Per-worker memory
    // is bounded by the 5120-px view cap (~0.5 GB per decode), so a small fixed
    // pool is safe.
    const hw = navigator.hardwareConcurrency || 4;
    const byCores = Math.max(1, Math.floor(hw * 0.5));
    const compute = Math.max(1, count ?? Math.min(byCores, 4));
    const all = Array.from({ length: compute + 1 }, () => new WorkerClient());
    this.store = all[0];
    this.compute = all.slice(1);
    this.inFlight = this.compute.map(() => 0);
    this.attach(this.store, 'store');
    this.compute.forEach((w, i) => this.attach(w, 'compute', i));
  }

  private attach(client: WorkerClient, kind: 'store' | 'compute', index = -1): void {
    client.onCrash = (message) => {
      // replace the dead worker immediately so later calls never hang
      const fresh = new WorkerClient();
      if (kind === 'store') {
        this.store = fresh;
        this.attach(fresh, 'store');
      } else {
        this.compute[index] = fresh;
        this.attach(fresh, 'compute', index);
      }
      this.onCrash?.(kind, message);
    };
  }

  get size(): number {
    return this.compute.length + 1;
  }

  /** Number of compute workers (worker 0 is the reserved high-priority one). */
  get computeCount(): number {
    return this.compute.length;
  }

  /** Run fn on a compute worker, retrying once if that worker crashed mid-call. */
  private async withComputeRetry<T>(fn: (w: WorkerClient) => Promise<T>): Promise<T> {
    try {
      return await this.withCompute(fn);
    } catch (err) {
      if ((err as Error & { code?: string }).code !== 'worker-crash') throw err;
      return this.withCompute(fn); // fresh worker was swapped in by the crash handler
    }
  }

  private async withComputeAt<T>(idx: number, fn: (w: WorkerClient) => Promise<T>): Promise<T> {
    this.inFlight[idx]++;
    try {
      return await fn(this.compute[idx]);
    } finally {
      this.inFlight[idx]--;
    }
  }

  private async withCompute<T>(fn: (w: WorkerClient) => Promise<T>): Promise<T> {
    let best = 0;
    for (let i = 1; i < this.compute.length; i++) {
      if (this.inFlight[i] < this.inFlight[best]) best = i;
    }
    return this.withComputeAt(best, fn);
  }

  /**
   * Background variant: never touches worker 0. Worker 0 is reserved for the
   * image currently being viewed, so a foreground decode is never queued
   * behind background work. Falls back to worker 0 only when it is the sole
   * compute worker.
   */
  private async withComputeBg<T>(fn: (w: WorkerClient) => Promise<T>): Promise<T> {
    if (this.compute.length === 1) return this.withComputeAt(0, fn);
    let best = 1;
    for (let i = 2; i < this.compute.length; i++) {
      if (this.inFlight[i] < this.inFlight[best]) best = i;
    }
    return this.withComputeAt(best, fn);
  }

  importPackage(packageId: string, raw: ArrayBuffer): Promise<ImportResult> {
    return this.store.importPackage(packageId, raw);
  }

  wrapLoose(packageId: string, raw: ArrayBuffer): Promise<ImportResult> {
    return this.store.wrapLoose(packageId, raw);
  }

  tryPassword(packageId: string, password: Uint8Array): Promise<OpenResult> {
    return this.store.tryPassword(packageId, password);
  }

  removePackage(packageId: string): Promise<void> {
    return this.store.removePackage(packageId);
  }

  fingerprint(raw: ArrayBuffer): Promise<{ hex: string }> {
    return this.store.fingerprint(raw);
  }

  /**
   * Decrypt (or read loose) an entry, then decode it on a compute worker with
   * the buffer TRANSFERRED (zero-copy — a structured clone of a 50 MB file
   * would copy 50 MB on the main thread per image). The stored codec decides
   * how the compute worker decodes (JXL codec vs browser image decoder).
   * Because a transferred buffer is detached, a worker crash means the bytes
   * are gone: re-fetch them from the store once and retry on the freshly
   * swapped-in worker.
   */
  private async decodeEntryTransferred(getBuf: () => Promise<StoredEntryResult>, bg = false): Promise<ImageResult> {
    const t0 = performance.now();
    const first = await getBuf();
    const decryptMs = Math.round(performance.now() - t0);
    const attempt = async (e: StoredEntryResult): Promise<ImageResult> => {
      const t1 = performance.now();
      const res = bg
        ? await this.withComputeBg((w) => w.decodeImage(e.buffer, e.codec, e.fileName, true))
        : await this.withComputeAt(0, (w) => w.decodeImage(e.buffer, e.codec, e.fileName, true));
      res.decryptMs = decryptMs;
      if (res.decodeMs === undefined) res.decodeMs = Math.round(performance.now() - t1);
      return res;
    };
    try {
      return await attempt(first);
    } catch (err) {
      if ((err as Error & { code?: string }).code !== 'worker-crash') throw err;
      return attempt(await getBuf()); // buffer was lost with the dead worker — fetch fresh bytes
    }
  }

  /**
   * Background path: decode on the least-busy NON-reserved compute worker
   * (never worker 0 — that one is exclusively for the image on screen).
   */
  async getImage(packageId: string, entryIndex: number, readOnly?: boolean): Promise<ImageResult> {
    return this.decodeEntryTransferred(() => readOnly
      ? this.store.readLoose(packageId).then((r): StoredEntryResult => ({ buffer: r.buffer, codec: 'jxl', fileName: '' }))
      : this.store.decryptEntry(packageId, entryIndex), true);
  }

  /**
   * High-priority path: decode on the always-present reserved worker 0, so the
   * image being viewed (and its immediate neighbors) is never stuck behind
   * background backfill. Retries once if that worker crashed.
   */
  async getImageHigh(packageId: string, entryIndex: number, readOnly?: boolean): Promise<ImageResult> {
    return this.decodeEntryTransferred(() => readOnly
      ? this.store.readLoose(packageId).then((r): StoredEntryResult => ({ buffer: r.buffer, codec: 'jxl', fileName: '' }))
      : this.store.decryptEntry(packageId, entryIndex));
  }

  async exportEntryPng(packageId: string, entryIndex: number, name: string): Promise<{ name: string; buffer: ArrayBuffer }> {
    const getBuf = () => this.store.decryptEntry(packageId, entryIndex);
    const entry = await getBuf();
    let png: BufferResult;
    try {
      png = await this.withComputeRetry((w) => w.decodeAndPng(entry.buffer, entry.codec, entry.fileName, true));
    } catch (err) {
      if ((err as Error & { code?: string }).code !== 'worker-crash') throw err;
      const entry2 = await getBuf();
      png = await this.withCompute((w) => w.decodeAndPng(entry2.buffer, entry2.codec, entry2.fileName, true));
    }
    return { name, buffer: png.buffer };
  }

  encodeSource(fileName: string, raw: ArrayBuffer, options: JxlEncodeOptions): Promise<{ buffer: ArrayBuffer; downscaledTo?: { width: number; height: number }; effort?: number; lossy?: boolean; encoder64?: boolean }> {
    // Reset the encoder module on the worker afterwards: WASM memory never
    // shrinks, so without this repeated encodes accumulate until the module
    // aborts on the 2 GB cap and later images get needlessly downscaled.
    return this.withCompute(async (w) => {
      try {
        const res = await w.encodeSource(fileName, raw, options);
        perfLog('encode-source', {
          encoder64: res.encoder64 ? 1 : 0,
          effort: res.effort ?? 0,
          lossy: res.lossy ? 1 : 0,
          downscaled: res.downscaledTo ? 1 : 0,
          outKB: Math.round(res.buffer.byteLength / 1024),
        });
        return res;
      } finally {
        void w.resetEncoder().catch(() => undefined);
      }
    });
  }

  encodeThumbnail(fileName: string, raw: ArrayBuffer): Promise<{ buffer: ArrayBuffer }> {
    return this.withCompute((w) => w.encodeThumbnail(fileName, raw));
  }

  /** Probe every worker for 64-bit (memory64) encoder support; true only if ALL can. */
  async probeEncoder64(): Promise<boolean> {
    const results = await Promise.all([
      this.store.probeEncoder64(),
      ...this.compute.map((w) => w.probeEncoder64()),
    ]);
    return results.every((r) => r.available);
  }

  /** Broadcast the force-disable-64 setting to every worker. */
  setEncoder64Allowed(allowed: boolean): Promise<void> {
    return Promise.all([
      this.store.setEncoder64Allowed(allowed),
      ...this.compute.map((w) => w.setEncoder64Allowed(allowed)),
    ]).then(() => undefined);
  }

  /** Broadcast the Settings "Max decoding resolution" cap (px, 0 = unlimited) to every worker. */
  setMaxDecodeRes(value: number): Promise<void> {
    return Promise.all([
      this.store.setMaxDecodeRes(value),
      ...this.compute.map((w) => w.setMaxDecodeRes(value)),
    ]).then(() => undefined);
  }

  /** Broadcast the Settings "browser decode" toggle to every worker. */
  setNativeJxlEnabled(enabled: boolean): void {
    void this.store.setNativeJxl(enabled).catch(() => undefined);
    for (const w of this.compute) void w.setNativeJxl(enabled).catch(() => undefined);
  }

  /** Calibrate every compute worker; resolves with the median throughput (MP/s at effort 7). */
  async calibrate(): Promise<{ mpPerSecAtEffort7: number; seconds: number }> {
    const results = await Promise.all(this.compute.map((w) => w.calibrate()));
    const sorted = results.map((r) => r.mpPerSecAtEffort7).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    return { mpPerSecAtEffort7: median, seconds: results[0]?.seconds ?? 0 };
  }

  /** Decrypt + decode the package thumbnail (store decrypts, compute decodes JXL). */
  async getThumbnail(packageId: string): Promise<ImageResult> {
    const { buffer } = await this.store.decryptThumbnail(packageId);
    return this.withComputeRetry((w) => w.decodeJxl(buffer));
  }

  buildPackage(images: PackageImageInput[], password: Uint8Array, thumbnail?: ArrayBuffer): Promise<{ buffer: ArrayBuffer }> {
    return this.store.buildPackage(images, password, thumbnail);
  }

  /** Decrypted bytes + codec of an entry — reused bit-exact when editing a set. */
  decryptEntryStored(packageId: string, entryIndex: number): Promise<StoredEntryResult> {
    return this.store.decryptEntry(packageId, entryIndex);
  }

  decryptThumbnailJxl(packageId: string): Promise<{ buffer: ArrayBuffer }> {
    return this.store.decryptThumbnail(packageId);
  }

  /** Encode the shown entry as a tiny JXL and encrypt it with the set's own key (savegame thumbnail). */
  saveCurrentThumb(packageId: string, entryIndex: number): Promise<{ nonce: ArrayBuffer; cipher: ArrayBuffer }> {
    return this.store.saveCurrentThumb(packageId, entryIndex);
  }

  /** Decrypt + decode a persisted current-image thumbnail (needs the set unlocked). */
  loadCurrentThumb(packageId: string, nonce: ArrayBuffer, cipher: ArrayBuffer): Promise<ImageResult> {
    return this.store.loadCurrentThumb(packageId, nonce, cipher);
  }
}
