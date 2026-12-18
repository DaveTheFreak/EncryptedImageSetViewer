/**
 * Key derivation: Argon2id only. Never PBKDF2, never plain SHA.
 * m_cost >= 64 MiB, t_cost 3, random salt per package.
 */
import { argon2id } from 'hash-wasm';
import { zeroize } from './bytes.js';

export const ARGON2_MEMORY_KIB = 64 * 1024; // 64 MiB (m_cost)
export const ARGON2_ITERATIONS = 3; // t_cost
export const ARGON2_PARALLELISM = 1;
export const KEY_LENGTH = 32;
export const SALT_LENGTH = 16;

/**
 * Derive a 32-byte package key from a password and the package salt.
 * The returned key is a fresh Uint8Array owned by the caller.
 */
export async function deriveKey(password: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  if (salt.length !== SALT_LENGTH) {
    throw new Error(`salt must be ${SALT_LENGTH} bytes`);
  }
  const key = await argon2id({
    password,
    salt,
    iterations: ARGON2_ITERATIONS,
    parallelism: ARGON2_PARALLELISM,
    memorySize: ARGON2_MEMORY_KIB,
    hashLength: KEY_LENGTH,
    outputType: 'binary',
  });
  return key;
}

/** A password held in memory only, as bytes, zeroizable. */
export class Password {
  private buf: Uint8Array;

  constructor(text: string) {
    this.buf = new TextEncoder().encode(text);
  }

  static fromBytes(buf: Uint8Array): Password {
    const p = Object.create(Password.prototype) as Password;
    p.buf = buf;
    return p;
  }

  get bytes(): Uint8Array {
    return this.buf;
  }

  dispose(): void {
    zeroize(this.buf);
  }
}
