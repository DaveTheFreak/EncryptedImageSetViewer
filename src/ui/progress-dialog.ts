/**
 * Blocking progress pop-up (same modal style as the password/confirm dialogs).
 * Used while importing sets/folders so the user sees where loading is and
 * cannot interact with the rest of the app meanwhile. UI-only, nothing persisted.
 */

let overlay: HTMLDivElement | null = null;
let fillEl: HTMLDivElement | null = null;
let textEl: HTMLParagraphElement | null = null;
let cancelHandler: (() => void) | null = null;

/**
 * Open the blocking progress pop-up. When onCancelRequest is given, an "X"
 * appears in the top right corner (like a window close button) and invokes it.
 */
export function progressOpen(title: string, onCancelRequest?: () => void): void {
  progressClose();
  cancelHandler = onCancelRequest ?? null;
  overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal-box">
      <button class="modal-close" title="Cancel" ${onCancelRequest ? '' : 'style="display:none"'}>✕</button>
      <div class="modal-title"></div>
      <div class="modal-progress"><div class="fill"></div></div>
      <p class="modal-progress-text"></p>
    </div>`;
  (overlay.querySelector('.modal-title') as HTMLDivElement).textContent = title;
  fillEl = overlay.querySelector('.fill') as HTMLDivElement;
  textEl = overlay.querySelector('.modal-progress-text') as HTMLParagraphElement;
  const closeBtn = overlay.querySelector('.modal-close') as HTMLButtonElement;
  closeBtn.addEventListener('click', () => cancelHandler?.());
  document.body.append(overlay);
  progressSet(0, 1, '');
}

export function progressSet(done: number, total: number, text: string): void {
  if (!overlay || !fillEl || !textEl) return;
  const frac = total > 0 ? Math.min(1, done / total) : 0;
  fillEl.style.width = `${Math.round(frac * 100)}%`;
  textEl.textContent = text;
}

export function progressClose(): void {
  overlay?.remove();
  overlay = null;
  fillEl = null;
  textEl = null;
  cancelHandler = null;
}
