/**
 * Session persistence ("savegame") via IndexedDB.
 *
 * What is stored: only the ENCRYPTED .jxlp package bytes (ciphertext — safe,
 * the password is still required to open anything) plus small metadata (file
 * name, image count, last viewed image, which set was selected). Passwords,
 * keys and decrypted/plaintext image data are NEVER stored; those stay
 * memory-only. Blobs and metadata live in separate object stores so that
 * position updates never rewrite the (large) ciphertext.
 */

const DB_NAME = 'jxlp-session';
const DB_VERSION = 2;
const BLOBS = 'blobs';   // fingerprint -> { fp, blob (encrypted package bytes), handle? }
const META = 'meta';     // fingerprint -> SessionMeta
const FOLDERS = 'folders'; // folder id -> FolderRecord

export interface SessionMeta {
  fingerprint: string; // sha256 hex of the package bytes — stable across sessions
  fileName: string;
  count: number;
  lastIndex: number;
  selected: boolean;
  savedAt: number;
  /** Creation/modification time of the source file at import (optional, absent in older records). */
  createdAt?: number;
  /** v2 packages: which index entry the stored thumbnail was made from (optional, absent in older records). */
  thumbIndex?: number;
  /** Original file size in bytes — used to detect re-picking a different same-named file on Refresh. */
  size?: number;
  /**
   * "Current image as Thumbnail" savegame: base64 of nonce‖cipher, where the
   * cipher is a tiny JXL of the last-viewed image encrypted with the set's OWN
   * key — unlocks with the same password, deleted with the set's record.
   */
  curThumb?: string;
  /** Folder this set belongs to (folders store), if any. */
  folderId?: string | null;
}

/** A folder in the packages list (pure grouping — holds no image data). Folders nest via parentId. */
export interface FolderRecord {
  id: string;
  name: string;
  collapsed: boolean;
  parentId?: string | null;
}

/** One shared connection for the whole session — opening IDB per write made navigation janky. */
let dbPromise: Promise<IDBDatabase> | null = null;
function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS, { keyPath: 'fp' });
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'fingerprint' });
        if (!db.objectStoreNames.contains(FOLDERS)) db.createObjectStore(FOLDERS, { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function withStore<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Save a newly imported package: ciphertext once, metadata separately. The optional file handle (File System Access API) is stored alongside so Refresh/Overwrite can address the exact original file. Returns false on quota errors. */
export async function savePackageBlob(fingerprint: string, blob: ArrayBuffer, handle?: unknown): Promise<boolean> {
  try {
    await withStore(BLOBS, 'readwrite', (s) => s.put({ fp: fingerprint, blob, handle }));
    return true;
  } catch {
    return false;
  }
}

export async function putMeta(meta: SessionMeta): Promise<boolean> {
  try {
    await withStore(META, 'readwrite', (s) => s.put(meta));
    return true;
  } catch {
    return false;
  }
}

export interface RestoredPackage {
  fingerprint: string;
  meta: SessionMeta;
  blob: ArrayBuffer;
  handle?: unknown;
}

/** Load all saved packages (blob + meta). */
export async function getAllPackages(): Promise<RestoredPackage[]> {
  try {
    const metas = await withStore<SessionMeta[]>(META, 'readonly', (s) => s.getAll());
    const out: RestoredPackage[] = [];
    for (const meta of metas) {
      const rec = await withStore<{ fp: string; blob: ArrayBuffer; handle?: unknown } | undefined>(BLOBS, 'readonly', (s) => s.get(meta.fingerprint));
      if (rec) out.push({ fingerprint: meta.fingerprint, meta, blob: rec.blob, handle: rec.handle });
    }
    return out;
  } catch {
    return [];
  }
}

export async function deletePackage(fingerprint: string): Promise<void> {
  try {
    await withStore(BLOBS, 'readwrite', (s) => s.delete(fingerprint));
    await withStore(META, 'readwrite', (s) => s.delete(fingerprint));
  } catch { /* best effort */ }
}

export async function clearAll(): Promise<void> {
  try {
    await withStore(BLOBS, 'readwrite', (s) => s.clear());
    await withStore(META, 'readwrite', (s) => s.clear());
    await withStore(FOLDERS, 'readwrite', (s) => s.clear());
  } catch { /* best effort */ }
}

export async function putFolder(rec: FolderRecord): Promise<void> {
  await withStore(FOLDERS, 'readwrite', (s) => s.put(rec));
}

export async function deleteFolder(id: string): Promise<void> {
  try {
    await withStore(FOLDERS, 'readwrite', (s) => s.delete(id));
  } catch { /* best effort */ }
}

export async function getAllFolders(): Promise<FolderRecord[]> {
  try {
    return await withStore<FolderRecord[]>(FOLDERS, 'readonly', (s) => s.getAll());
  } catch {
    return [];
  }
}
