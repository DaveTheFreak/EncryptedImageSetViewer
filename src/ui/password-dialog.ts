/**
 * The only modal in the app: the password prompt. Memory-only handling,
 * nothing is ever persisted.
 */

let overlay: HTMLDivElement | null = null;
let input: HTMLInputElement | null = null;
let errorEl: HTMLDivElement | null = null;
let okBtn: HTMLButtonElement | null = null;
let activeResolve: ((v: string | null) => void) | null = null;

function ensureDom(): void {
  if (overlay) return;
  overlay = document.createElement('div');
  overlay.className = 'modal-overlay hidden';

  const box = document.createElement('div');
  box.className = 'modal-box';

  const title = document.createElement('div');
  title.className = 'modal-title';
  title.textContent = 'Password';

  input = document.createElement('input');
  input.type = 'password';
  input.className = 'modal-input';
  input.autocomplete = 'off';

  errorEl = document.createElement('div');
  errorEl.className = 'modal-error hidden';

  const buttons = document.createElement('div');
  buttons.className = 'modal-buttons';
  const ok = document.createElement('button');
  ok.textContent = 'Unlock';
  ok.className = 'btn primary';
  okBtn = ok;
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  cancel.className = 'btn';
  buttons.append(ok, cancel);

  box.append(title, input, errorEl, buttons);
  overlay.append(box);
  document.body.append(overlay);

  const finish = (value: string | null) => {
    if (!activeResolve) return;
    const r = activeResolve;
    activeResolve = null;
    overlay!.classList.add('hidden');
    r(value);
  };
  ok.addEventListener('click', () => finish(input!.value));
  cancel.addEventListener('click', () => finish(null));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(input!.value);
    if (e.key === 'Escape') finish(null);
  });
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) finish(null);
  });
}

/** Prompt for a password. Resolves null on cancel. */
export function promptPassword(message: string, action = 'Unlock'): Promise<string | null> {
  ensureDom();
  const title = overlay!.querySelector('.modal-title') as HTMLDivElement;
  title.textContent = message;
  if (okBtn) okBtn.textContent = action;
  input!.value = '';
  errorEl!.classList.add('hidden');
  overlay!.classList.remove('hidden');
  input!.focus();
  return new Promise((resolve) => {
    activeResolve = resolve;
  });
}

/** Prompt twice; passwords must match and be non-empty. Loops on mismatch. */
export async function promptPasswordTwice(message: string, action = 'Unlock'): Promise<string | null> {
  for (;;) {
    const first = await promptPassword(`${message} — enter password`, action);
    if (first === null) return null;
    if (first.length === 0) {
      ensureDom();
      errorEl!.textContent = 'Password must not be empty';
      errorEl!.classList.remove('hidden');
      continue;
    }
    const second = await promptPassword(`${message} — confirm password`, action);
    if (second === null) return null;
    if (first !== second) {
      ensureDom();
      errorEl!.textContent = 'Passwords do not match';
      errorEl!.classList.remove('hidden');
      continue;
    }
    return first;
  }
}

let textOverlay: HTMLDivElement | null = null;
let textInput: HTMLInputElement | null = null;
let activeTextResolve: ((v: string | null) => void) | null = null;

/** In-app confirm pop-up (same modal style as the other dialogs — no native browser confirm). Resolves false on cancel/Escape/backdrop. */
export function confirmDialog(message: string, action = 'Delete'): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal-box">
        <div class="modal-title">Confirm</div>
        <p class="hint confirm-msg"></p>
        <div class="modal-buttons">
          <button class="btn primary"></button>
          <button class="btn">Cancel</button>
        </div>
      </div>`;
    (overlay.querySelector('.confirm-msg') as HTMLParagraphElement).textContent = message;
    const [ok, cancel] = overlay.querySelectorAll('.btn');
    (ok as HTMLButtonElement).textContent = action;
    document.body.append(overlay);
    let done = false;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') finish(false);
    };
    const finish = (v: boolean) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(v);
    };
    ok.addEventListener('click', () => finish(true));
    cancel.addEventListener('click', () => finish(false));
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) finish(false); });
    document.addEventListener('keydown', onKey);
  });
}

/**
 * In-app choice pop-up with arbitrary option buttons (same modal style).
 * Resolves the clicked option index; null on extra Cancel button/backdrop/Escape.
 * Pass showCancel=false to offer only the given options.
 */
export function choiceDialog(title: string, message: string, options: string[], showCancel = true): Promise<number | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal-box">
        <div class="modal-title"></div>
        <p class="hint confirm-msg"></p>
        <div class="modal-buttons"></div>
      </div>`;
    (overlay.querySelector('.modal-title') as HTMLDivElement).textContent = title;
    (overlay.querySelector('.confirm-msg') as HTMLParagraphElement).textContent = message;
    const buttons = overlay.querySelector('.modal-buttons') as HTMLDivElement;
    let done = false;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') finish(null); };
    const finish = (v: number | null) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(v);
    };
    options.forEach((label, i) => {
      const b = document.createElement('button');
      b.className = 'btn' + (i === 0 ? ' primary' : '');
      b.textContent = label;
      b.addEventListener('click', () => finish(i));
      buttons.append(b);
    });
    if (showCancel) {
      const cancel = document.createElement('button');
      cancel.className = 'btn';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => finish(null));
      buttons.append(cancel);
    }
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) finish(null); });
    document.addEventListener('keydown', onKey);
    document.body.append(overlay);
  });
}

/** Prompt for a text value (e.g. the package file name), pre-filled with a suggestion. Null on cancel. */
export function promptText(message: string, suggestion: string): Promise<string | null> {
  if (!textOverlay) {
    textOverlay = document.createElement('div');
    textOverlay.id = 'text-modal';
    textOverlay.className = 'modal-overlay hidden';
    textOverlay.innerHTML = `
      <div class="modal-box">
        <div class="modal-title"></div>
        <input class="modal-input" type="text" autocomplete="off" />
        <div class="modal-buttons">
          <button class="btn primary">OK</button>
          <button class="btn">Cancel</button>
        </div>
      </div>`;
    document.body.append(textOverlay);
    textInput = textOverlay.querySelector('.modal-input') as HTMLInputElement;
    const [ok, cancel] = textOverlay.querySelectorAll('.btn');
    const finish = (v: string | null) => {
      if (!activeTextResolve) return;
      const r = activeTextResolve;
      activeTextResolve = null;
      textOverlay!.classList.add('hidden');
      r(v);
    };
    ok.addEventListener('click', () => finish(textInput!.value.trim() === '' ? null : textInput!.value.trim()));
    cancel.addEventListener('click', () => finish(null));
    textInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(textInput!.value.trim() === '' ? null : textInput!.value.trim());
      if (e.key === 'Escape') finish(null);
    });
    textOverlay.addEventListener('mousedown', (e) => {
      if (e.target === textOverlay) finish(null);
    });
  }
  const title = textOverlay.querySelector('.modal-title') as HTMLDivElement;
  title.textContent = message;
  textInput!.value = suggestion;
  textOverlay.classList.remove('hidden');
  textInput!.focus();
  textInput!.select();
  return new Promise((resolve) => {
    activeTextResolve = resolve;
  });
}

/** Show a transient toast message. */
let toastTimer: number | undefined;
export function toast(message: string, ms = 2000): void {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast hidden';
    document.body.append(el);
  }
  el.textContent = message;
  el.classList.remove('hidden');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el!.classList.add('hidden'), ms);
}

/** Blocking error pop-up (modal with a single OK button). */
export function showError(message: string): void {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const box = document.createElement('div');
  box.className = 'modal-box';
  const title = document.createElement('div');
  title.className = 'modal-title';
  title.textContent = 'Error';
  const msg = document.createElement('div');
  msg.className = 'modal-error';
  msg.style.whiteSpace = 'pre-wrap';
  msg.textContent = message;
  const buttons = document.createElement('div');
  buttons.className = 'modal-buttons';
  const ok = document.createElement('button');
  ok.className = 'btn primary';
  ok.textContent = 'OK';
  ok.addEventListener('click', () => overlay.remove());
  buttons.append(ok);
  box.append(title, msg, buttons);
  overlay.append(box);
  document.body.append(overlay);
  ok.focus();
}
