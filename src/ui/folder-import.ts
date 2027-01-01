/**
 * Drag & drop of FOLDERS into the app window. The DataTransfer item exposes a
 * directory via webkitGetAsEntry(); we walk it recursively and collect every
 * .jxlp file (sets). Subfolders are allowed as long as a set is within them —
 * paths without any set contribute nothing, and a dropped folder with no sets
 * at all is ignored entirely.
 */

/** Minimal structural view of a FileSystemEntry (mockable in tests). */
export interface EntryLike {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  /** File entries: hand the File to the callback. */
  file?: (cb: (f: File) => void) => void;
  /** Directory entries: reader yields batches of child entries. */
  createReader?: () => { readEntries: (cb: (entries: EntryLike[]) => void) => void };
}

export function isPackageFileName(name: string): boolean {
  return name.toLowerCase().endsWith('.jxlp');
}

/** A collected set file plus its path segments relative to the dropped root (root name is segment 0). */
export interface CollectedFile {
  file: File;
  relPath: string[];
}

async function readAllEntries(reader: { readEntries: (cb: (entries: EntryLike[]) => void) => void }): Promise<EntryLike[]> {
  // readEntries returns at most 100 entries per call; empty batch = done
  const out: EntryLike[] = [];
  for (;;) {
    const batch = await new Promise<EntryLike[]>((resolve) => reader.readEntries(resolve));
    if (batch.length === 0) return out;
    out.push(...batch);
  }
}

async function collectFromEntry(entry: EntryLike, prefix: string[], out: CollectedFile[]): Promise<void> {
  if (entry.isFile) {
    if (isPackageFileName(entry.name) && entry.file) {
      await new Promise<void>((resolve) => entry.file!((f) => { out.push({ file: f, relPath: [...prefix, entry.name] }); resolve(); }));
    }
    return;
  }
  if (entry.isDirectory && entry.createReader) {
    const children = await readAllEntries(entry.createReader());
    for (const child of children) await collectFromEntry(child, [...prefix, entry.name], out);
  }
}
// note: collectFromEntry is first called with prefix=[] — the directory branch
// appends the directory's own name, so relPath[0] is always the root name

/**
 * Collect all .jxlp files inside a dropped directory entry (recursively).
 * Each file carries its path relative to the dropped root (segments, file name
 * last) so the folder tree can be mirrored. files = [] means "no sets here,
 * do nothing".
 */
export async function collectPackageFilesFromFolder(entry: EntryLike): Promise<{ rootName: string; files: CollectedFile[] }> {
  const files: CollectedFile[] = [];
  // prefix starts empty; the directory branch appends each directory's name,
  // so relPath[0] is always the root name (same as the other collectors)
  await collectFromEntry(entry, [], files);
  return { rootName: entry.name, files };
}

/** Minimal structural view of a FileSystemDirectoryHandle (mockable in tests). */
export interface DirHandleLike {
  name: string;
  kind: 'directory' | 'file';
  getFile?: () => Promise<File>;
  entries?: () => AsyncIterable<[string, DirHandleLike]>;
}

async function collectFromDirHandle(dir: DirHandleLike, prefix: string[], out: CollectedFile[]): Promise<void> {
  if (!dir.entries) return;
  for await (const [, child] of dir.entries()) {
    if (child.kind === 'file') {
      if (isPackageFileName(child.name) && child.getFile) out.push({ file: await child.getFile(), relPath: [...prefix, child.name] });
    } else {
      await collectFromDirHandle(child, [...prefix, child.name], out);
    }
  }
}

/** Walk a picked directory handle (File System Access API) for .jxlp files. */
export async function collectPackageFilesFromDirHandle(dir: DirHandleLike): Promise<{ rootName: string; files: CollectedFile[] }> {
  const files: CollectedFile[] = [];
  await collectFromDirHandle(dir, [dir.name], files);
  return { rootName: dir.name, files };
}

/** Fallback for browsers without showDirectoryPicker: <input webkitdirectory>. */
export function packageFilesFromDirectoryInput(files: File[]): { rootName: string; files: CollectedFile[] } {
  const rootName = (files[0]?.webkitRelativePath ?? 'Folder').split('/')[0] || 'Folder';
  const collected: CollectedFile[] = [];
  for (const f of files) {
    if (!isPackageFileName(f.name)) continue;
    const rel = (f.webkitRelativePath || `${rootName}/${f.name}`).split('/');
    collected.push({ file: f, relPath: rel });
  }
  return { rootName, files: collected };
}

/**
 * Mirror the directory structure of collected files as a folder tree.
 * Every path segment that contains at least one set becomes a folder;
 * the root (segment 0) is the dropped folder itself. Returns the folder
 * descriptors (with parentId links) and, per file, the id of its folder
 * (the deepest directory containing it).
 */
export function buildFolderTree(rootName: string, files: CollectedFile[], makeId: () => string): {
  folders: { id: string; name: string; parentId: string | null }[];
  folderIdOfFile: Map<File, string>;
} {
  const folders: { id: string; name: string; parentId: string | null }[] = [];
  const idByPath = new Map<string, string>();
  const folderIdOfFile = new Map<File, string>();
  const ensure = (segments: string[]): string => {
    // segments[0] is the root name
    let parentId: string | null = null;
    let path = '';
    for (const seg of segments) {
      path = path ? `${path}/${seg}` : seg;
      let id = idByPath.get(path);
      if (!id) {
        id = makeId();
        idByPath.set(path, id);
        folders.push({ id, name: seg, parentId });
      }
      parentId = id;
    }
    return parentId!;
  };
  for (const { file, relPath } of files) {
    // folder path = all segments except the file name
    const dirSegs = relPath.slice(0, -1);
    folderIdOfFile.set(file, ensure(dirSegs.length ? dirSegs : [rootName]));
  }
  // ensure the root folder always exists even if all sets sit directly in it
  if (!idByPath.has(rootName)) {
    const id = makeId();
    idByPath.set(rootName, id);
    folders.push({ id, name: rootName, parentId: null });
  }
  return { folders, folderIdOfFile };
}
