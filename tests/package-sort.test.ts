// @vitest-environment jsdom
/**
 * Packages/Sets list sorting: Added (insertion/add time), Name, Date (file
 * creation time from the savegame), each with ascending/descending order,
 * driven by the dropdown + direction button and persisted to localStorage.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

// jsdom has no 2D canvas — the view only needs the renderer for image display,
// not for list sorting
vi.mock('../src/ui/renderer.js', () => ({
  createRenderer: vi.fn(async () => ({ kind: 'mock', prewarm: () => {}, render: () => {}, clear: () => {}, dispose: () => {} })),
}));

import { MainView } from '../src/ui/main-view.js';
import type { PackageView } from '../src/ui/state.js';

function mk(id: string, fileName: string, addedAt: number, createdAt?: number): PackageView {
  return { id, fileName, status: 'open', count: 1, names: [fileName], addedAt, createdAt };
}

function makeView(pkgs: PackageView[]) {
  const deps = {
    worker: {} as never,
    packages: pkgs,
    folders: [] as never[],
    folderOfPkg: () => null,
    onCreateFolder: () => {}, onDeleteFolder: () => {}, onToggleFolder: () => {}, onAssignFolder: () => {},
    onImportFolder: () => {},
    isActive: () => true,
    onOpenFiles: () => {}, onEncrypt: () => {}, onExport: () => {}, onSettings: () => {},
    onEditSet: () => {}, onSelectPackage: () => {}, onUnlockPackage: () => {},
    onRemovePackage: () => {}, onRefreshPackage: () => {}, onExportPackages: () => {},
  };
  const view = new MainView(deps);
  document.body.append(view.root);
  return view;
}

const P = [
  mk('a', 'banana.jxlp', 300, 3000),
  mk('b', 'apple.jxlp', 100, 1000),
  mk('c', 'cherry.jxlp', 200, 2000),
];

function order(view: MainView): string[] {
  return (view as unknown as { sortedPackages(): PackageView[] }).sortedPackages().map((p) => p.id);
}

describe('package sort modes and direction', () => {
  beforeEach(() => localStorage.clear());

  it('Added asc = insertion order, desc = reversed', () => {
    const v = makeView([...P]);
    const anyV = v as unknown as { sortMode: string; sortDir: string };
    anyV.sortMode = 'added'; anyV.sortDir = 'asc';
    expect(order(v)).toEqual(['a', 'b', 'c']);
    anyV.sortDir = 'desc';
    expect(order(v)).toEqual(['c', 'b', 'a']);
  });

  it('Name asc/desc alphabetical', () => {
    const v = makeView([...P]);
    const anyV = v as unknown as { sortMode: string; sortDir: string };
    anyV.sortMode = 'name'; anyV.sortDir = 'asc';
    expect(order(v)).toEqual(['b', 'a', 'c']); // apple, banana, cherry
    anyV.sortDir = 'desc';
    expect(order(v)).toEqual(['c', 'a', 'b']);
  });

  it('Date asc/desc by file creation time (createdAt), falling back to addedAt', () => {
    const v = makeView([...P]);
    const anyV = v as unknown as { sortMode: string; sortDir: string };
    anyV.sortMode = 'date'; anyV.sortDir = 'asc';
    expect(order(v)).toEqual(['b', 'c', 'a']); // 1000, 2000, 3000
    anyV.sortDir = 'desc';
    expect(order(v)).toEqual(['a', 'c', 'b']);
  });

  it('Date falls back to addedAt when createdAt is missing', () => {
    const v = makeView([mk('x', 'x.jxlp', 50), mk('y', 'y.jxlp', 10)]);
    const anyV = v as unknown as { sortMode: string; sortDir: string };
    anyV.sortMode = 'date'; anyV.sortDir = 'asc';
    expect(order(v)).toEqual(['y', 'x']);
  });

  it('dropdown + dir button drive the sort and persist to the savegame', () => {
    const v = makeView([...P]);
    const sortEl = v.root.querySelector('#pkg-sort') as HTMLSelectElement;
    const dirBtn = v.root.querySelector('#pkg-sort-dir') as HTMLButtonElement;
    sortEl.value = 'date';
    sortEl.dispatchEvent(new Event('change'));
    expect(order(v)).toEqual(['b', 'c', 'a']);
    expect(localStorage.getItem('jxlp-sort')).toBe('date');
    dirBtn.click();
    expect(order(v)).toEqual(['a', 'c', 'b']);
    expect(localStorage.getItem('jxlp-sort-dir')).toBe('desc');
    dirBtn.click();
    expect(order(v)).toEqual(['b', 'c', 'a']);
    expect(localStorage.getItem('jxlp-sort-dir')).toBe('asc');
  });

  it('savegame values are restored on construction', () => {
    localStorage.setItem('jxlp-sort', 'name');
    localStorage.setItem('jxlp-sort-dir', 'desc');
    const v = makeView([...P]);
    expect(order(v)).toEqual(['c', 'a', 'b']);
    const sortEl = v.root.querySelector('#pkg-sort') as HTMLSelectElement;
    const dirBtn = v.root.querySelector('#pkg-sort-dir') as HTMLButtonElement;
    expect(sortEl.value).toBe('name');
    expect(dirBtn.textContent).toBe('▼');
  });
});
