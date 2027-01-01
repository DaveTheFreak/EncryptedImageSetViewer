// @vitest-environment jsdom
/**
 * Folders in the packages list: grouping, collapse, and the confirm pop-up
 * used before deleting a folder (no native browser confirm()).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../src/ui/renderer.js', () => ({
  createRenderer: vi.fn(async () => ({ kind: 'mock', prewarm: () => {}, render: () => {}, clear: () => {}, dispose: () => {} })),
}));

import { MainView } from '../src/ui/main-view.js';
import type { PackageView, FolderView } from '../src/ui/state.js';
import { confirmDialog } from '../src/ui/password-dialog.js';

function mk(id: string, fileName: string): PackageView {
  return { id, fileName, status: 'open', count: 1, names: [fileName], addedAt: 1, createdAt: 1 };
}

function makeView(pkgs: PackageView[], folders: FolderView[], folderOf: Record<string, string>) {
  const deps = {
    worker: {} as never,
    packages: pkgs,
    folders,
    folderOfPkg: (id: string) => folderOf[id] ?? null,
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

describe('packages list with folders', () => {
  beforeEach(() => { document.body.innerHTML = ''; localStorage.clear(); });

  it('renders unassigned sets first, then folder headers with their sets indented', () => {
    const pkgs = [mk('a', 'loose.jxlp'), mk('b', 'in-f.jxlp'), mk('c', 'also-f.jxlp')];
    const folders: FolderView[] = [{ id: 'f1', name: 'Folder', collapsed: false }];
    const view = makeView(pkgs, folders, { b: 'f1', c: 'f1' });
    view.renderPackageList();
    const items = [...view.root.querySelectorAll<HTMLElement>('#package-list > li')];
    expect(items.map((li) => li.className.replace(' selected', ''))).toEqual(['pkg-item', 'pkg-folder', 'pkg-item in-folder', 'pkg-item in-folder']);
    expect(items[0].dataset.id).toBe('a');
    expect(items[1].dataset.folderId).toBe('f1');
    expect(items[2].dataset.id).toBe('b');
    view.root.remove();
  });

  it('collapsed folder hides its sets; expanding shows them again', () => {
    const pkgs = [mk('b', 'in-f.jxlp')];
    const folders: FolderView[] = [{ id: 'f1', name: 'Folder', collapsed: true }];
    const view = makeView(pkgs, folders, { b: 'f1' });
    view.renderPackageList();
    expect(view.root.querySelectorAll('#package-list > li.pkg-item').length).toBe(0);
    folders[0].collapsed = false;
    view.renderPackageList();
    expect(view.root.querySelectorAll('#package-list > li.pkg-item').length).toBe(1);
    view.root.remove();
  });

  it('folder header shows the member count', () => {
    const pkgs = [mk('b', 'x.jxlp'), mk('c', 'y.jxlp')];
    const folders: FolderView[] = [{ id: 'f1', name: 'F', collapsed: false }];
    const view = makeView(pkgs, folders, { b: 'f1', c: 'f1' });
    view.renderPackageList();
    expect(view.root.querySelector('.pkg-folder .pkg-meta')?.textContent).toBe('2 sets');
    view.root.remove();
  });
});

describe('confirmDialog (in-app pop-up, no native confirm)', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('resolves true on the action button and removes the overlay', async () => {
    const p = confirmDialog('Delete folder?', 'Delete');
    const overlay = document.body.querySelector('.modal-overlay')!;
    expect(overlay).toBeTruthy();
    (overlay.querySelector('.btn.primary') as HTMLButtonElement).click();
    await expect(p).resolves.toBe(true);
    expect(document.body.querySelector('.modal-overlay')).toBeNull();
  });

  it('resolves false on cancel', async () => {
    const p = confirmDialog('Sure?');
    const buttons = document.body.querySelectorAll('.modal-overlay .btn');
    (buttons[1] as HTMLButtonElement).click();
    await expect(p).resolves.toBe(false);
  });
});

describe('progress dialog (import feedback)', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('opens a blocking overlay, updates bar + text, closes cleanly', async () => {
    const { progressOpen, progressSet, progressClose } = await import('../src/ui/progress-dialog.js');
    progressOpen('Importing sets…');
    const overlay = document.body.querySelector('.modal-overlay') as HTMLElement;
    expect(overlay).toBeTruthy();
    expect((overlay.querySelector('.modal-title') as HTMLElement).textContent).toBe('Importing sets…');
    progressSet(1, 4, '1/4: a.jxlp');
    const fill = overlay.querySelector('.fill') as HTMLElement;
    expect(fill.style.width).toBe('25%');
    expect((overlay.querySelector('.modal-progress-text') as HTMLElement).textContent).toBe('1/4: a.jxlp');
    progressSet(4, 4, '4/4 done');
    expect(fill.style.width).toBe('100%');
    progressClose();
    expect(document.body.querySelector('.modal-overlay')).toBeNull();
  });
});

describe('nested folders rendering', () => {
  beforeEach(() => { document.body.innerHTML = ''; localStorage.clear(); });

  it('renders subfolders indented under their parent', () => {
    const pkgs = [mk('x', 'a.jxlp'), mk('y', 'b.jxlp')];
    const folders: FolderView[] = [
      { id: 'root', name: 'Root', collapsed: false, parentId: null },
      { id: 'sub', name: 'Sub', collapsed: false, parentId: 'root' },
    ];
    const view = makeView(pkgs, folders, { x: 'root', y: 'sub' });
    view.renderPackageList();
    const lis = [...view.root.querySelectorAll<HTMLElement>('#package-list > li')];
    const classes = lis.map((li) => li.className.replace(' selected', ''));
    expect(classes).toEqual(['pkg-folder', 'pkg-item in-folder', 'pkg-folder', 'pkg-item in-folder']);
    const margins = lis.map((li) => li.style.marginLeft);
    expect(margins).toEqual(['0px', '16px', '16px', '32px']);
    view.root.remove();
  });
});

describe('progress dialog cancel (X) + choiceDialog', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('shows the X only when a cancel handler is given and fires it on click', async () => {
    const { progressOpen, progressClose } = await import('../src/ui/progress-dialog.js');
    let asked = 0;
    progressOpen('Importing sets…', () => { asked++; });
    const closeBtn = document.body.querySelector('.modal-close') as HTMLButtonElement;
    expect(closeBtn).toBeTruthy();
    expect(closeBtn.style.display).not.toBe('none');
    closeBtn.click();
    expect(asked).toBe(1);
    progressClose();
    // without a handler the X is hidden
    progressOpen('Importing…');
    expect((document.body.querySelector('.modal-close') as HTMLButtonElement).style.display).toBe('none');
    progressClose();
  });

  it('choiceDialog resolves the clicked option index, null on Escape; extra Cancel button is optional', async () => {
    const { choiceDialog } = await import('../src/ui/password-dialog.js');
    // cancel-import dialog: only Yes/No, no extra Cancel button
    const p = choiceDialog('Cancel import?', 'Are you sure you want to cancel?', ['Yes', 'No'], false);
    const btns = [...document.body.querySelectorAll<HTMLButtonElement>('.modal-overlay .btn')];
    expect(btns.map((b) => b.textContent)).toEqual(['Yes', 'No']);
    btns[0].click();
    await expect(p).resolves.toBe(0);
    // default keeps the extra Cancel button; Escape resolves null
    const p2 = choiceDialog('t', 'm', ['A', 'B']);
    const btns2 = [...document.body.querySelectorAll<HTMLButtonElement>('.modal-overlay .btn')];
    expect(btns2.map((b) => b.textContent)).toEqual(['A', 'B', 'Cancel']);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await expect(p2).resolves.toBeNull();
  });
});
