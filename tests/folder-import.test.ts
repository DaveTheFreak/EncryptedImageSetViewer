// @vitest-environment jsdom
/**
 * Folder drag & drop: recursive collection of .jxlp files from a dropped
 * directory (subfolders allowed; paths without sets contribute nothing).
 */
import { describe, it, expect } from 'vitest';
import { collectPackageFilesFromFolder, collectPackageFilesFromDirHandle, packageFilesFromDirectoryInput, buildFolderTree, isPackageFileName, type EntryLike, type DirHandleLike, type CollectedFile } from '../src/ui/folder-import.js';

function fileEntry(name: string): EntryLike {
  return { name, isFile: true, isDirectory: false, file: (cb) => cb(new File(['x'], name)) };
}
const cf = (file: File, relPath: string[]): CollectedFile => ({ file, relPath });
function dirEntry(name: string, children: EntryLike[]): EntryLike {
  return {
    name,
    isFile: false,
    isDirectory: true,
    createReader: () => {
      let sent = false;
      // real API contract: batches of entries, then an EMPTY batch when done
      return { readEntries: (cb) => { if (sent) cb([]); else { sent = true; cb(children); } } };
    },
  };
}

describe('isPackageFileName', () => {
  it('accepts .jxlp case-insensitively, rejects others', () => {
    expect(isPackageFileName('A.JXLP')).toBe(true);
    expect(isPackageFileName('a.jxlp')).toBe(true);
    expect(isPackageFileName('a.png')).toBe(false);
    expect(isPackageFileName('a.jxl')).toBe(false);
  });
});

describe('collectPackageFilesFromFolder', () => {
  it('collects .jxlp files recursively with relative paths, skipping non-package files', async () => {
    const root = dirEntry('MyFolder', [
      fileEntry('set1.jxlp'),
      fileEntry('notes.txt'),
      dirEntry('sub', [fileEntry('set2.JXLP'), fileEntry('img.png')]),
      dirEntry('empty-sub', [fileEntry('readme.md')]),
    ]);
    const { rootName, files } = await collectPackageFilesFromFolder(root);
    expect(rootName).toBe('MyFolder');
    expect(files.map((f) => f.file.name).sort()).toEqual(['set1.jxlp', 'set2.JXLP']);
    const byName = new Map(files.map((f) => [f.file.name, f.relPath]));
    expect(byName.get('set1.jxlp')).toEqual(['MyFolder', 'set1.jxlp']);
    expect(byName.get('set2.JXLP')).toEqual(['MyFolder', 'sub', 'set2.JXLP']);
  });

  it('returns no files for a folder without any set (caller then does nothing)', async () => {
    const root = dirEntry('NoSets', [dirEntry('inner', [fileEntry('a.png')])]);
    const { files } = await collectPackageFilesFromFolder(root);
    expect(files).toEqual([]);
  });
});

describe('buildFolderTree (subfolder mirroring)', () => {
  it('creates nested folders mirroring the directory structure', () => {
    let n = 0;
    const files: CollectedFile[] = [
      cf(new File(['x'], 'a.jxlp'), ['Root', 'a.jxlp']),
      cf(new File(['x'], 'b.jxlp'), ['Root', 'sub', 'b.jxlp']),
      cf(new File(['x'], 'c.jxlp'), ['Root', 'sub', 'deep', 'c.jxlp']),
    ];
    const { folders, folderIdOfFile } = buildFolderTree('Root', files, () => `f${++n}`);
    const byName = new Map(folders.map((f) => [f.name, f]));
    expect(folders.map((f) => f.name).sort()).toEqual(['Root', 'deep', 'sub']);
    expect(byName.get('Root')!.parentId).toBeNull();
    expect(byName.get('sub')!.parentId).toBe(byName.get('Root')!.id);
    expect(byName.get('deep')!.parentId).toBe(byName.get('sub')!.id);
    expect(folderIdOfFile.get(files[0].file)).toBe(byName.get('Root')!.id);
    expect(folderIdOfFile.get(files[1].file)).toBe(byName.get('sub')!.id);
    expect(folderIdOfFile.get(files[2].file)).toBe(byName.get('deep')!.id);
  });

  it('flat folder: only the root folder is created', () => {
    let n = 0;
    const files: CollectedFile[] = [cf(new File(['x'], 'a.jxlp'), ['Root', 'a.jxlp'])];
    const { folders } = buildFolderTree('Root', files, () => `f${++n}`);
    expect(folders).toEqual([{ id: 'f1', name: 'Root', parentId: null }]);
  });
});

describe('collectPackageFilesFromDirHandle (Import Folder picker)', () => {
  it('walks a directory handle recursively', async () => {
    const dir: DirHandleLike = {
      name: 'Picked',
      kind: 'directory',
      entries: async function* () {
        yield ['a.jxlp', { name: 'a.jxlp', kind: 'file', getFile: async () => new File(['x'], 'a.jxlp') }];
        yield ['sub', { name: 'sub', kind: 'directory', entries: async function* () {
          yield ['b.jxlp', { name: 'b.jxlp', kind: 'file', getFile: async () => new File(['x'], 'b.jxlp') }];
          yield ['c.png', { name: 'c.png', kind: 'file', getFile: async () => new File(['x'], 'c.png') }];
        } }];
      },
    };
    const { rootName, files } = await collectPackageFilesFromDirHandle(dir);
    expect(rootName).toBe('Picked');
    expect(files.map((f) => f.file.name).sort()).toEqual(['a.jxlp', 'b.jxlp']);
    expect(files.find((f) => f.file.name === 'b.jxlp')!.relPath).toEqual(['Picked', 'sub', 'b.jxlp']);
  });
});

describe('packageFilesFromDirectoryInput (webkitdirectory fallback)', () => {
  it('filters to .jxlp and derives the root folder name from webkitRelativePath', () => {
    const mk = (path: string) => { const f = new File(['x'], path.split('/').pop()!); Object.defineProperty(f, 'webkitRelativePath', { value: path }); return f; };
    const { rootName, files } = packageFilesFromDirectoryInput([mk('Holiday/set1.jxlp'), mk('Holiday/beach.png'), mk('Holiday/2024/set2.jxlp')]);
    expect(rootName).toBe('Holiday');
    expect(files.map((f) => f.file.name).sort()).toEqual(['set1.jxlp', 'set2.jxlp']);
    expect(files.find((f) => f.file.name === 'set2.jxlp')!.relPath).toEqual(['Holiday', '2024', 'set2.jxlp']);
  });
});
