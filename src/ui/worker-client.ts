/** Promise-based client for one codec/crypto worker. */
import type { JxlEncodeOptions } from '../core/jxl.js';
import type { PackageImageInput, EntryCodec } from '../core/package.js';

export interface ImportResult {
  count: number;
}

export interface OpenResult {
  entries: { name: string; fileName: string; codec: EntryCodec; byteLength: number; offset: number }[];
}

export interface ImageResult {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  /** Diagnostics (perf log only): which decoder produced the pixels, and timings. */
  backend?: 'native' | 'wasm' | 'browser';
  decryptMs?: number;
  decodeMs?: number;
}

export interface BufferResult {
  buffer: ArrayBuffer;
}

/** Decrypted entry bytes plus its index metadata (codec + original file name). */
export interface StoredEntryResult {
  buffer: ArrayBuffer;
  codec: EntryCodec;
  fileName: string;
}

type Request =
  | { id: number; type: 'importPackage'; packageId: string; raw: ArrayBuffer }
  | { id: number; type: 'tryPassword'; packageId: string; password: Uint8Array }
  | { id: number; type: 'wrapLoose'; packageId: string; raw: ArrayBuffer }
  | { id: number; type: 'removePackage'; packageId: string }
  | { id: number; type: 'fingerprint'; raw: ArrayBuffer }
  | { id: number; type: 'decryptEntry'; packageId: string; entryIndex: number }
  | { id: number; type: 'readLoose'; packageId: string }
  | { id: number; type: 'decodeJxl'; buffer: ArrayBuffer }
  | { id: number; type: 'decodeImage'; buffer: ArrayBuffer; codec: EntryCodec; fileName: string }
  | { id: number; type: 'decodeAndPng'; buffer: ArrayBuffer; codec?: EntryCodec; fileName?: string }
  | { id: number; type: 'encodeSource'; fileName: string; raw: ArrayBuffer; options: JxlEncodeOptions }
  | { id: number; type: 'encodeThumbnail'; fileName: string; raw: ArrayBuffer }
  | { id: number; type: 'decryptThumbnail'; packageId: string }
  | { id: number; type: 'saveCurrentThumb'; packageId: string; entryIndex: number }
  | { id: number; type: 'loadCurrentThumb'; packageId: string; nonce: ArrayBuffer; cipher: ArrayBuffer }
  | { id: number; type: 'buildPackage'; images: PackageImageInput[]; password: Uint8Array; thumbnail?: ArrayBuffer }
  | { id: number; type: 'resetEncoder' }
  | { id: number; type: 'setNativeJxl'; enabled: boolean }
  | { id: number; type: 'probeEncoder64' }
  | { id: number; type: 'setEncoder64Allowed'; allowed: boolean }
  | { id: number; type: 'setMaxDecodeRes'; value: number }
  | { id: number; type: 'calibrate' };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export class WorkerClient {
  private worker: Worker;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  private dead = false;
  /** Called when the underlying worker dies (e.g. OOM kill on huge images). */
  onCrash: ((message: string) => void) | null = null;

  constructor() {
    this.worker = this.spawn();
  }

  private spawn(): Worker {
    const worker = new Worker(new URL('../worker/codec-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent) => {
      const msg = e.data as { id: number; ok: boolean; result?: unknown; error?: string; code?: 'auth' | 'malformed' };
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.result as never);
      } else {
        const err = new Error(msg.error ?? 'Worker error') as Error & { code?: string };
        err.code = msg.code;
        entry.reject(err);
      }
    };
    // If the worker itself dies (e.g. killed for out-of-memory on huge
    // images), no reply will ever arrive — reject everything so callers
    // surface an error instead of hanging forever, then report the crash so
    // the pool can replace this client.
    const crash = (e: ErrorEvent | Event) => {
      const msg = (e as ErrorEvent).message ? `Worker stopped unexpectedly: ${(e as ErrorEvent).message}` : 'Worker stopped unexpectedly (out of memory?)';
      this.dead = true;
      for (const entry of this.pending.values()) {
        const err = new Error(msg) as Error & { code?: string };
        err.code = 'worker-crash';
        entry.reject(err);
      }
      this.pending.clear();
      this.onCrash?.(msg);
    };
    worker.onerror = crash;
    worker.onmessageerror = crash;
    return worker;
  }

  /** Replace the dead worker with a fresh one (all in-worker state is lost). */
  restart(): void {
    try {
      this.worker.terminate();
    } catch { /* already dead */ }
    this.pending.clear();
    this.worker = this.spawn();
    this.dead = false;
  }

  get isDead(): boolean {
    return this.dead;
  }

  private call<T>(req: DistributiveOmit<Request, 'id'>, transfer?: Transferable[]): Promise<T> {
    if (this.dead) {
      const err = new Error('Worker stopped unexpectedly') as Error & { code?: string };
      err.code = 'worker-crash';
      return Promise.reject(err);
    }
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: never) => void, reject });
      this.worker.postMessage({ ...req, id }, transfer ?? []);
    });
  }

  importPackage(packageId: string, raw: ArrayBuffer): Promise<ImportResult> {
    return this.call({ type: 'importPackage', packageId, raw });
  }

  tryPassword(packageId: string, password: Uint8Array): Promise<OpenResult> {
    const copy = password.slice();
    return this.call<OpenResult>({ type: 'tryPassword', packageId, password: copy }).then((r) => {
      copy.fill(0);
      return r;
    });
  }

  wrapLoose(packageId: string, raw: ArrayBuffer): Promise<ImportResult> {
    return this.call({ type: 'wrapLoose', packageId, raw });
  }

  decryptEntry(packageId: string, entryIndex: number): Promise<StoredEntryResult> {
    return this.call({ type: 'decryptEntry', packageId, entryIndex });
  }

  readLoose(packageId: string): Promise<BufferResult> {
    return this.call({ type: 'readLoose', packageId });
  }

  /**
   * Decode JXL bytes. With transfer=true the buffer is MOVED into the worker
   * (zero-copy) instead of structured-cloned — the caller must not use it
   * afterwards (a crashed worker takes the buffer with it, so callers that
   * retry re-fetch the bytes).
   */
  decodeJxl(buffer: ArrayBuffer, transfer = false): Promise<ImageResult> {
    return this.call({ type: 'decodeJxl', buffer }, transfer ? [buffer] : undefined);
  }

  /**
   * Decode a stored entry of any codec (JXL via the codec wrapper, png/jpeg/
   * other via the browser's image decoder) into RGBA pixels.
   */
  decodeImage(buffer: ArrayBuffer, codec: EntryCodec, fileName: string, transfer = false): Promise<ImageResult> {
    return this.call({ type: 'decodeImage', buffer, codec, fileName }, transfer ? [buffer] : undefined);
  }

  /** Decode an entry (any codec) and re-encode as PNG; transfer works the same as for decodeJxl. */
  decodeAndPng(buffer: ArrayBuffer, codec: EntryCodec = 'jxl', fileName = '', transfer = false): Promise<BufferResult> {
    return this.call({ type: 'decodeAndPng', buffer, codec, fileName }, transfer ? [buffer] : undefined);
  }

  encodeSource(fileName: string, raw: ArrayBuffer, options: JxlEncodeOptions): Promise<{ buffer: ArrayBuffer; downscaledTo?: { width: number; height: number }; effort?: number; lossy?: boolean; encoder64?: boolean }> {
    // transfer (move, not clone) the source bytes into the worker — for 8K
    // PNGs that buffer is 100+ MB and cloning it would double peak memory
    return this.call({ type: 'encodeSource', fileName, raw, options }, [raw]);
  }

  encodeThumbnail(fileName: string, raw: ArrayBuffer): Promise<{ buffer: ArrayBuffer }> {
    return this.call({ type: 'encodeThumbnail', fileName, raw }, [raw]);
  }

  decryptThumbnail(packageId: string): Promise<{ buffer: ArrayBuffer }> {
    return this.call({ type: 'decryptThumbnail', packageId });
  }

  saveCurrentThumb(packageId: string, entryIndex: number): Promise<{ nonce: ArrayBuffer; cipher: ArrayBuffer }> {
    return this.call({ type: 'saveCurrentThumb', packageId, entryIndex });
  }

  loadCurrentThumb(packageId: string, nonce: ArrayBuffer, cipher: ArrayBuffer): Promise<ImageResult> {
    return this.call({ type: 'loadCurrentThumb', packageId, nonce, cipher }, [nonce, cipher]);
  }

  buildPackage(images: PackageImageInput[], password: Uint8Array, thumbnail?: ArrayBuffer): Promise<{ buffer: ArrayBuffer }> {
    const copy = password.slice();
    return this.call<{ buffer: ArrayBuffer }>({ type: 'buildPackage', images, password: copy, thumbnail }).then((r) => {
      copy.fill(0);
      return r;
    });
  }

  removePackage(packageId: string): Promise<void> {
    return this.call({ type: 'removePackage', packageId });
  }

  fingerprint(raw: ArrayBuffer): Promise<{ hex: string }> {
    return this.call({ type: 'fingerprint', raw });
  }

  resetEncoder(): Promise<void> {
    return this.call({ type: 'resetEncoder' });
  }

  /** Enable/disable the native browser JXL decoder inside this worker (Settings). */
  setNativeJxl(enabled: boolean): Promise<void> {
    return this.call({ type: 'setNativeJxl', enabled });
  }

  /** Ask the worker whether the shipped 64-bit (memory64) JXL encoder loads here. */
  probeEncoder64(): Promise<{ available: boolean }> {
    return this.call({ type: 'probeEncoder64' });
  }

  /** Force-allow/disable the 64-bit encoder inside this worker (Settings toggle). */
  setEncoder64Allowed(allowed: boolean): Promise<void> {
    return this.call({ type: 'setEncoder64Allowed', allowed });
  }

  /** Set the viewing-decode cap (long edge px, 0 = unlimited) inside this worker. */
  setMaxDecodeRes(value: number): Promise<void> {
    return this.call({ type: 'setMaxDecodeRes', value });
  }

  calibrate(): Promise<{ mpPerSecAtEffort7: number; seconds: number }> {
    return this.call({ type: 'calibrate' });
  }
}
