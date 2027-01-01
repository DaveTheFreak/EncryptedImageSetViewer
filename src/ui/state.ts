/** Shared UI state types. */

export interface PackageView {
  id: string;
  fileName: string;
  status: 'locked' | 'open' | 'error';
  count: number;
  /** Display names, available once open. */
  names: string[];
  /** Original file names (with extension), available once open. */
  fileNames?: string[];
  /** Stored codec per entry (v4 packages; older ones are all 'jxl'), available once open. */
  codecs?: string[];
  /** Stored plaintext byte length per entry, available once open. */
  byteLengths?: number[];
  errorMessage?: string;
  /** Loose .jxl wrapped into a read-only in-memory single-image package. */
  readOnly?: boolean;
  /** Original file size in bytes (for the store-worker memory reserve). */
  size?: number;
  /** When the set was added to the app (ms epoch; from the session savegame on restore) — used by the Added sort. */
  addedAt?: number;
  /** Creation/modification time of the source file (ms epoch, from the File at import; persisted in the savegame) — used by the Date sort. */
  createdAt?: number;
}

export interface ViewerSelection {
  packageId: string;
  index: number;
}

/** A folder grouping sets in the packages list (no image data — name + collapsed state only). Folders nest via parentId. */
export interface FolderView {
  id: string;
  name: string;
  collapsed: boolean;
  /** Parent folder id; null/undefined for top-level folders. */
  parentId?: string | null;
}
