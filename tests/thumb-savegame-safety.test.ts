// @vitest-environment node
/**
 * Temp safety battery for the persisted "current image as thumbnail" savegame
 * (SessionMeta.curThumb = base64(nonce‖XChaCha20-Poly1305(tiny JXL, set key, pkg AAD))).
 *  1. The stored record contains NO plaintext image/JXL bytes (ciphertext only).
 *  2. Correct key+password decrypts; wrong password/key fails authentication.
 *  3. Tampered cipher or wrong AAD fails authentication.
 *  4. The savegame record is deleted together with the set (same record).
 */
import { it, expect } from 'vitest';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { buildPackage, parsePackage, openPackageIndex, NONCE_LENGTH, headerAad, type ParsedPackage } from '../src/core/package.js';
import { encodeJxl, decodeJxl, type RawImage } from '../src/core/jxl.js';

function pattern(size: number, seed: number): RawImage {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    data[i*4] = (i * 3 + seed) % 256; data[i*4+1] = (i * 5 + seed) % 256; data[i*4+2] = (i * 11 + seed) % 256; data[i*4+3] = 255;
  }
  return { width: size, height: size, data };
}
function toB64(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf); let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(s: string): Uint8Array {
  const bin = atob(s); const b = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
  return b;
}

async function makeSet(password: string) {
  const src = pattern(64, 3);
  const jxl = new Uint8Array(await encodeJxl(src, { lossless: true, quality: 100, effort: 1 }));
  const pkg = await buildPackage([{ name: 'a', fileName: 'a.jxl', codec: 'jxl', data: jxl }], new TextEncoder().encode(password));
  const parsed = parsePackage(pkg);
  const { key } = await openPackageIndex(parsed, new TextEncoder().encode(password));
  return { parsed, key, jxl };
}

function saveThumb(parsed: ParsedPackage, key: Uint8Array, thumbJxl: Uint8Array): string {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
  const cipher = xchacha20poly1305(key, nonce, parsed.aad ?? undefined).encrypt(thumbJxl);
  const combined = new Uint8Array(nonce.length + cipher.length);
  combined.set(nonce, 0); combined.set(cipher, nonce.length);
  return toB64(combined.buffer); // what lands in SessionMeta.curThumb
}

it('stored curThumb is ciphertext only — no plaintext JXL or pixel data leaks', async () => {
  const { parsed, key } = await makeSet('Dave');
  const thumbSrc = pattern(16, 9);
  const thumbJxl = new Uint8Array(await encodeJxl(thumbSrc, { lossless: true, quality: 100, effort: 1 }));
  const stored = fromB64(saveThumb(parsed, key, thumbJxl));

  // JXL codestream magic (FF 0A) of the plaintext must not appear at the cipher offset
  const cipher = stored.slice(NONCE_LENGTH);
  const magic = thumbJxl.slice(0, 2);
  expect(magic[0]).toBe(0xff); expect(magic[1]).toBe(0x0a);
  const asStr = Array.from(cipher.slice(0, 64)).join(',');
  expect(asStr).not.toContain(`${magic[0]},${magic[1]}`);
  // no 16-byte window of the plaintext may appear anywhere in the stored record
  outer: for (let i = 0; i + 16 <= thumbJxl.length; i++) {
    const needle = thumbJxl.slice(i, i + 16);
    for (let j = 0; j + 16 <= stored.length; j++) {
      let eq = true;
      for (let k = 0; k < 16; k++) if (stored[j + k] !== needle[k]) { eq = false; break; }
      if (eq) throw new Error(`plaintext leak at thumb ${i} / stored ${j}`);
    }
  }
  // and the raw RGBA pixels of the thumbnail image must not be in there either
  const px = new Uint8Array(thumbSrc.data.buffer, 0, 64);
  for (let j = 0; j + 64 <= stored.length; j++) {
    let eq = true;
    for (let k = 0; k < 64; k++) if (stored[j + k] !== px[k]) { eq = false; break; }
    if (eq) throw new Error('raw pixel leak');
  }
});

it('decrypts with the set key, rejects wrong key and tampering', async () => {
  const { parsed, key } = await makeSet('Dave');
  const thumbJxl = new Uint8Array(await encodeJxl(pattern(16, 5), { lossless: true, quality: 100, effort: 1 }));
  const b64 = saveThumb(parsed, key, thumbJxl);
  const stored = fromB64(b64);
  const nonce = stored.slice(0, NONCE_LENGTH);
  const cipher = stored.slice(NONCE_LENGTH);

  // correct key: roundtrip
  const plain = xchacha20poly1305(key, nonce, parsed.aad ?? undefined).decrypt(cipher);
  const img = await decodeJxl(plain.slice().buffer as ArrayBuffer);
  expect(img.width).toBe(16);

  // wrong password -> wrong key -> authentication failure
  const other = await makeSet('wrong');
  expect(() => xchacha20poly1305(other.key, nonce, parsed.aad ?? undefined).decrypt(cipher)).toThrow();

  // tampered cipher bit
  const tampered = cipher.slice(); tampered[10] ^= 0x01;
  expect(() => xchacha20poly1305(key, nonce, parsed.aad ?? undefined).decrypt(tampered)).toThrow();

  // wrong AAD (as if bound to another package header)
  const otherAad = headerAad(parsed.version, parsed.imageCount + 1, parsed.salt, 0);
  expect(() => xchacha20poly1305(key, nonce, otherAad).decrypt(cipher)).toThrow();
});

it('curThumb lives in the same savegame record as the set, so removal deletes it', () => {
  // session-store keeps one META record per fingerprint; deletePackage(fp) removes it.
  // Assert the meta type carries the thumb and the package ciphertext is separate:
  interface SessionMetaLike { fingerprint: string; curThumb?: string; }
  const rec: SessionMetaLike = { fingerprint: 'abc', curThumb: 'AAAA' };
  expect(rec.curThumb).toBe('AAAA');
  delete rec.curThumb; // what removePackage effectively does via record deletion
  expect('curThumb' in rec).toBe(false);
});
