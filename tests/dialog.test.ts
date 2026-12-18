// @vitest-environment jsdom
/**
 * Regression tests for "works the first time, dead the second time" bugs in
 * the modal prompts (the filename-prompt bug was exactly this class).
 */
import { describe, it, expect } from 'vitest';
import { promptText, promptPassword, promptPasswordTwice } from '../src/ui/password-dialog.js';

// note: the dialog module caches its modal elements for reuse (that is the
// behavior under test), so tests must NOT wipe document.body between cases.
const tick = () => new Promise((r) => setTimeout(r, 0));

function textInput(): HTMLInputElement {
  return document.querySelector('#text-modal .modal-input') as HTMLInputElement;
}
function textOk(): HTMLButtonElement {
  return document.querySelector('#text-modal .btn.primary') as HTMLButtonElement;
}
function pwInput(): HTMLInputElement {
  return document.querySelector('.modal-overlay:not(#text-modal) .modal-input') as HTMLInputElement;
}
function pwOk(): HTMLButtonElement {
  return document.querySelector('.modal-overlay:not(#text-modal) .modal-box .btn.primary') as HTMLButtonElement;
}
function pressEnter(el: HTMLElement): void {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}

describe('promptText reuse', () => {
  it('resolves via Enter on the 1st, 2nd and 3rd call', async () => {
    const p1 = promptText('name', 'sug');
    expect(textInput().value).toBe('sug');
    textInput().value = 'first';
    pressEnter(textInput());
    await expect(p1).resolves.toBe('first');

    const p2 = promptText('name', 'sug');
    textInput().value = 'second';
    pressEnter(textInput());
    await expect(p2).resolves.toBe('second');

    const p3 = promptText('name', 'sug');
    textInput().value = 'third';
    textOk().click();
    await expect(p3).resolves.toBe('third');
  });

  it('cancel resolves null and the prompt still works afterwards', async () => {
    const p1 = promptText('name', 'sug');
    (document.querySelector('#text-modal .btn:not(.primary)') as HTMLButtonElement).click();
    await expect(p1).resolves.toBeNull();

    const p2 = promptText('name', 'sug');
    textInput().value = 'after-cancel';
    pressEnter(textInput());
    await expect(p2).resolves.toBe('after-cancel');
  });

  it('empty input resolves null (treated as cancel)', async () => {
    const p1 = promptText('name', 'sug');
    textInput().value = '   ';
    pressEnter(textInput());
    await expect(p1).resolves.toBeNull();
  });
});

describe('promptPassword reuse', () => {
  it('resolves on repeated calls via Enter, button and Escape', async () => {
    const p1 = promptPassword('pw');
    pwInput().value = 'one';
    pressEnter(pwInput());
    await expect(p1).resolves.toBe('one');

    const p2 = promptPassword('pw');
    pwInput().value = 'two';
    pwOk().click();
    await expect(p2).resolves.toBe('two');

    const p3 = promptPassword('pw');
    pwInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await expect(p3).resolves.toBeNull();

    const p4 = promptPassword('pw');
    pwInput().value = 'four';
    pressEnter(pwInput());
    await expect(p4).resolves.toBe('four');
  });

  it('promptPasswordTwice loops on mismatch, then succeeds', async () => {
    const p = promptPasswordTwice('pw');
    pwInput().value = 'aaa';
    pwOk().click();
    await tick();
    pwInput().value = 'bbb'; // mismatch
    pwOk().click();
    await tick();
    pwInput().value = 'ccc'; // new attempt
    pwOk().click();
    await tick();
    pwInput().value = 'ccc';
    pwOk().click();
    await expect(p).resolves.toBe('ccc');
  });
});
