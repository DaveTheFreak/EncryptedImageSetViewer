/**
 * Session-scoped key/password store. Memory only: never written to
 * localStorage, sessionStorage, IndexedDB, Cache API or cookies.
 */
import { zeroize } from './bytes.js';
import type { Password } from './kdf.js';

export class SessionStore {
  private passwords: Password[] = [];
  private keys = new Map<string, Uint8Array>();

  addPassword(pw: Password): void {
    this.passwords.push(pw);
  }

  getPasswords(): readonly Password[] {
    return this.passwords;
  }

  setKey(packageId: string, key: Uint8Array): void {
    const old = this.keys.get(packageId);
    if (old) zeroize(old);
    this.keys.set(packageId, key);
  }

  getKey(packageId: string): Uint8Array | undefined {
    return this.keys.get(packageId);
  }

  deleteKey(packageId: string): void {
    const old = this.keys.get(packageId);
    if (old) zeroize(old);
    this.keys.delete(packageId);
  }

  /** Drop every password and key, zeroizing the underlying buffers. */
  clear(): void {
    for (const pw of this.passwords) pw.dispose();
    this.passwords = [];
    for (const key of this.keys.values()) zeroize(key);
    this.keys.clear();
  }
}
