import { describe, it, expect } from 'vitest';
import {
  buildPackage,
  parsePackage,
  openPackageIndex,
  decryptEntry,
  decryptThumbnail,
  serializeIndex,
  parseIndexBlob,
  MAGIC,
  FORMAT_VERSION,
} from '../src/core/package.js';
import { ByteWriter } from '../src/core/bytes.js';
import { AuthenticationError, MalformedPackageError } from '../src/core/errors.js';

const password = new TextEncoder().encode('correct horse battery staple');
const wrongPassword = new TextEncoder().encode('Tr0ub4dor&3');

function sampleImages() {
  return [
    { name: 'first', fileName: 'a.jxl', codec: 'jxl' as const, data: new Uint8Array([1, 2, 3, 4, 5]) },
    { name: 'second image', fileName: 'b.png', codec: 'png' as const, data: new Uint8Array(1000).map((_, i) => i % 251) },
    { name: 'third', fileName: 'c.jpg', codec: 'jpeg' as const, data: new Uint8Array([9, 8, 7]) },
  ];
}

describe('package format roundtrip', () => {
  it('builds, parses, opens and decrypts with correct password; index order preserved', async () => {
    const images = sampleImages();
    const pkgBuf = await buildPackage(images, password);
    const pkg = parsePackage(pkgBuf);

    expect(pkg.version).toBe(FORMAT_VERSION);
    expect(pkg.imageCount).toBe(3);
    expect(pkg.entries).toHaveLength(3);

    const { key, index } = await openPackageIndex(pkg, password);
    expect(index.entries.map((e) => e.name)).toEqual(['first', 'second image', 'third']);
    expect(index.entries.map((e) => e.fileName)).toEqual(['a.jxl', 'b.png', 'c.jpg']);
    expect(index.entries.map((e) => e.codec)).toEqual(['jxl', 'png', 'jpeg']);
    expect(index.entries.map((e) => e.byteLength)).toEqual([5, 1000, 3]);

    for (let i = 0; i < images.length; i++) {
      const plain = decryptEntry(pkg, i, key);
      expect(Array.from(plain)).toEqual(Array.from(images[i].data));
    }
  });

  it('uses a fresh salt and fresh nonces per package and per entry', async () => {
    const images = sampleImages();
    const a = parsePackage(await buildPackage(images, password));
    const b = parsePackage(await buildPackage(images, password));
    expect(Array.from(a.salt)).not.toEqual(Array.from(b.salt));
    expect(Array.from(a.indexNonce)).not.toEqual(Array.from(b.indexNonce));
    for (let i = 0; i < a.entries.length; i++) {
      expect(Array.from(a.entries[i].nonce)).not.toEqual(Array.from(b.entries[i].nonce));
    }
  });

  it('contains no plaintext names anywhere in the package bytes', async () => {
    const images = sampleImages();
    const buf = await buildPackage(images, password);
    const bytes = new Uint8Array(buf);
    const haystack = Array.from(bytes);
    const needle = Array.from(new TextEncoder().encode('second image'));
    const contains = (h: number[], n: number[]) =>
      h.some((_, i) => n.every((b, j) => h[i + j] === b));
    expect(contains(haystack, needle)).toBe(false);
    expect(contains(haystack, Array.from(new TextEncoder().encode('b.png')))).toBe(false);
    // raw image bytes must not appear in plaintext either
    expect(contains(haystack, [1, 2, 3, 4, 5])).toBe(false);
  });
});

describe('authentication vs corruption', () => {
  it('wrong password -> AuthenticationError on index open', async () => {
    const pkg = parsePackage(await buildPackage(sampleImages(), password));
    await expect(openPackageIndex(pkg, wrongPassword)).rejects.toBeInstanceOf(AuthenticationError);
  });

  it('tampered index ciphertext -> AuthenticationError', async () => {
    const buf = await buildPackage(sampleImages(), password);
    const pkg = parsePackage(buf);
    const tampered = buf.slice(0);
    new Uint8Array(tampered)[pkg.indexCipherOffset + 3] ^= 0xff;
    const pkg2 = parsePackage(tampered);
    await expect(openPackageIndex(pkg2, password)).rejects.toBeInstanceOf(AuthenticationError);
  });

  it('tampered entry ciphertext -> AuthenticationError on decrypt', async () => {
    const buf = await buildPackage(sampleImages(), password);
    const pkg = parsePackage(buf);
    const { key } = await openPackageIndex(pkg, password);
    const tampered = buf.slice(0);
    const loc = pkg.entries[1];
    new Uint8Array(tampered)[loc.cipherOffset + 10] ^= 0x01;
    const pkg2 = parsePackage(tampered);
    expect(() => decryptEntry(pkg2, 1, key)).toThrow(AuthenticationError);
  });

  it('bad magic -> MalformedPackageError', async () => {
    const buf = await buildPackage(sampleImages(), password);
    const bad = buf.slice(0);
    new Uint8Array(bad)[0] ^= 0xff;
    expect(() => parsePackage(bad)).toThrow(MalformedPackageError);
  });

  it('truncated package -> MalformedPackageError', async () => {
    const buf = await buildPackage(sampleImages(), password);
    expect(() => parsePackage(buf.slice(0, 20))).toThrow(MalformedPackageError);
    expect(() => parsePackage(buf.slice(0, buf.byteLength - 5))).toThrow(MalformedPackageError);
  });

  it('trailing garbage -> MalformedPackageError', async () => {
    const buf = await buildPackage(sampleImages(), password);
    const padded = new Uint8Array(buf.byteLength + 4);
    padded.set(new Uint8Array(buf), 0);
    expect(() => parsePackage(padded.buffer)).toThrow(MalformedPackageError);
  });

  it('unsupported version -> MalformedPackageError', async () => {
    const buf = await buildPackage(sampleImages(), password);
    const bad = buf.slice(0);
    new DataView(bad).setUint16(8, 999, false);
    expect(() => parsePackage(bad)).toThrow(MalformedPackageError);
  });

  it('empty input -> MalformedPackageError', async () => {
    expect(() => parsePackage(new ArrayBuffer(0))).toThrow(MalformedPackageError);
  });
});

describe('index blob codec', () => {
  it('v4: stores an encrypted thumbnail that roundtrips and resists tampering', async () => {
    const images = sampleImages();
    const thumb = new Uint8Array([0xff, 0x0a, 1, 2, 3, 4, 5, 6]); // fake JXL bytes
    const pkgBuf = await buildPackage(images, password, thumb);
    const pkg = parsePackage(pkgBuf);
    expect(pkg.version).toBe(4);
    expect(pkg.aad).not.toBeNull();
    expect(pkg.thumb).not.toBeNull();
    expect(pkg.imageCount).toBe(3);

    const { key } = await openPackageIndex(pkg, password);
    expect(Array.from(decryptThumbnail(pkg, key))).toEqual(Array.from(thumb));
    // entries still fine
    expect(Array.from(decryptEntry(pkg, 0, key))).toEqual(Array.from(images[0].data));

    // tampered thumbnail -> AuthenticationError
    const tampered = new Uint8Array(pkgBuf.slice(0));
    tampered[pkg.thumb!.cipherOffset] ^= 0x01;
    const pkg2 = parsePackage(tampered.buffer);
    await expect(async () => decryptThumbnail(pkg2, key)).rejects.toBeInstanceOf(AuthenticationError);
    expect(() => decryptThumbnail(pkg2, key)).toThrowError(AuthenticationError);

    // wrong password cannot read the thumbnail either
    const { key: wrongKey } = await (async () => {
      try {
        return await openPackageIndex(pkg, wrongPassword);
      } catch {
        return { key: new Uint8Array(32) };
      }
    })();
    expect(() => decryptThumbnail(pkg, wrongKey)).toThrowError(AuthenticationError);
  });

  it('v4 without thumbnail: flag 0, no thumb slot, entries intact', async () => {
    const pkgBuf = await buildPackage(sampleImages(), password);
    const pkg = parsePackage(pkgBuf);
    expect(pkg.version).toBe(4);
    expect(pkg.thumb).toBeNull();
    expect(() => decryptThumbnail(pkg, new Uint8Array(32))).toThrowError(MalformedPackageError);
    const { key } = await openPackageIndex(pkg, password);
    expect(Array.from(decryptEntry(pkg, 2, key))).toEqual([9, 8, 7]);
  });

  it('v4 binds the header as AAD: tampering with a header byte fails authentication', async () => {
    const images = sampleImages();
    const thumb = new Uint8Array([0xff, 0x0a, 1, 2, 3, 4, 5, 6]);
    const pkgBuf = await buildPackage(images, password, thumb);
    const pkg = parsePackage(pkgBuf);
    const { key } = await openPackageIndex(pkg, password);

    // flip the salt byte: parses fine structurally, but the AAD (and the key
    // derivation input) no longer match -> auth failure, not silent acceptance
    const tampered = pkgBuf.slice(0);
    new Uint8Array(tampered)[8 + 2 + 4 + 5] ^= 0x01; // salt byte
    const pkg2 = parsePackage(tampered);
    await expect(openPackageIndex(pkg2, password)).rejects.toBeInstanceOf(AuthenticationError);
    // and entries of the tampered package cannot be decrypted with the old key
    expect(() => decryptEntry(pkg2, 0, key)).toThrow(AuthenticationError);
  });

  it('legacy v2 packages (written without AAD) still parse and open', async () => {
    // hand-craft a minimal v2 package exactly the way the old writer did:
    // no AAD on any AEAD operation
    const { deriveKey, SALT_LENGTH } = await import('../src/core/kdf.js');
    const { xchacha20poly1305 } = await import('@noble/ciphers/chacha.js');
    const { randomBytes } = await import('@noble/ciphers/utils.js');
    const salt = randomBytes(SALT_LENGTH);
    const key = await deriveKey(password, salt);
    const enc = (nonce: Uint8Array, pt: Uint8Array) => xchacha20poly1305(key, nonce).encrypt(pt);
    const thumb = new Uint8Array([0xff, 0x0a, 9, 9]);
    const thumbNonce = randomBytes(24);
    const thumbCipher = enc(thumbNonce, thumb);
    const indexNonce = randomBytes(24);
    const entryNonce = randomBytes(24);
    const entryCipher = enc(entryNonce, new Uint8Array([4, 2]));
    const prefixLen = 8 + 2 + 4 + 16 + 1 + 24 + 8 + thumbCipher.length + 24 + 4;
    const indexCipher = enc(indexNonce, serializeIndex({ entries: [{ name: 'legacy', fileName: 'l.jxl', codec: 'jxl', byteLength: 2, offset: prefixLen + 24 + 8 }] }, 2));
    const w = new ByteWriter();
    w.bytes(MAGIC);
    w.u16(2);
    w.u32(1);
    w.bytes(salt);
    w.u8(1);
    w.bytes(thumbNonce);
    w.u64(thumbCipher.length);
    w.bytes(thumbCipher);
    w.bytes(indexNonce);
    w.u32(indexCipher.length);
    w.bytes(indexCipher);
    w.bytes(entryNonce);
    w.u64(entryCipher.length);
    w.bytes(entryCipher);
    const pkg = parsePackage(w.toArrayBuffer());
    expect(pkg.version).toBe(2);
    expect(pkg.aad).toBeNull(); // legacy path: no AAD
    const { key: k2, index } = await openPackageIndex(pkg, password);
    expect(index.entries[0].name).toBe('legacy');
    expect(Array.from(decryptEntry(pkg, 0, k2))).toEqual([4, 2]);
    expect(Array.from(decryptThumbnail(pkg, k2))).toEqual(Array.from(thumb));
  });

  it('legacy v3 packages (AAD, no codec byte in index) still parse and open', async () => {
    // hand-craft a v3 package exactly the way the v3 writer did: AAD bound,
    // index entries without a codec byte
    const { deriveKey, SALT_LENGTH } = await import('../src/core/kdf.js');
    const { xchacha20poly1305 } = await import('@noble/ciphers/chacha.js');
    const { randomBytes } = await import('@noble/ciphers/utils.js');
    const { headerAad } = await import('../src/core/package.js');
    const salt = randomBytes(SALT_LENGTH);
    const key = await deriveKey(password, salt);
    const aad = headerAad(3, 1, salt, 0);
    const enc = (nonce: Uint8Array, pt: Uint8Array) => xchacha20poly1305(key, nonce, aad).encrypt(pt);
    const indexNonce = randomBytes(24);
    const entryNonce = randomBytes(24);
    const entryCipher = enc(entryNonce, new Uint8Array([5, 6]));
    const prefixLen = 8 + 2 + 4 + 16 + 1 + 24 + 4;
    const indexCipher = enc(indexNonce, serializeIndex({ entries: [{ name: 'v3old', fileName: 'v.jxl', codec: 'jxl', byteLength: 2, offset: prefixLen + 24 + 8 }] }, 3));
    const w = new ByteWriter();
    w.bytes(MAGIC);
    w.u16(3);
    w.u32(1);
    w.bytes(salt);
    w.u8(0);
    w.bytes(indexNonce);
    w.u32(indexCipher.length);
    w.bytes(indexCipher);
    w.bytes(entryNonce);
    w.u64(entryCipher.length);
    w.bytes(entryCipher);
    const pkg = parsePackage(w.toArrayBuffer());
    expect(pkg.version).toBe(3);
    expect(pkg.aad).not.toBeNull();
    const { key: k3, index } = await openPackageIndex(pkg, password);
    expect(index.entries[0].name).toBe('v3old');
    expect(index.entries[0].codec).toBe('jxl'); // defaulted
    expect(Array.from(decryptEntry(pkg, 0, k3))).toEqual([5, 6]);
  });

  it('v1 packages (no thumbnail slot) still parse and open', async () => {
    // hand-craft a minimal v1 package: magic, v1, count=1, salt, index, 1 entry
    const { deriveKey, SALT_LENGTH } = await import('../src/core/kdf.js');
    const { xchacha20poly1305 } = await import('@noble/ciphers/chacha.js');
    const { randomBytes } = await import('@noble/ciphers/utils.js');
    const salt = randomBytes(SALT_LENGTH);
    const key = await deriveKey(password, salt);
    const enc = (nonce: Uint8Array, pt: Uint8Array) => xchacha20poly1305(key, nonce).encrypt(pt);
    const indexNonce = randomBytes(24);
    const indexCipher = enc(indexNonce, serializeIndex({ entries: [{ name: 'old', fileName: 'old.jxl', codec: 'jxl', byteLength: 3, offset: 8 + 2 + 4 + 16 + 24 + 4 + 0 + 24 + 8 }] }, 1));
    const entryNonce = randomBytes(24);
    const entryCipher = enc(entryNonce, new Uint8Array([7, 7, 7]));
    const w = new ByteWriter();
    w.bytes(MAGIC);
    w.u16(1);
    w.u32(1);
    w.bytes(salt);
    w.bytes(indexNonce);
    w.u32(indexCipher.length);
    w.bytes(indexCipher);
    w.bytes(entryNonce);
    w.u64(entryCipher.length);
    w.bytes(entryCipher);
    const pkg = parsePackage(w.toArrayBuffer());
    expect(pkg.version).toBe(1);
    expect(pkg.thumb).toBeNull();
    const { key: k2, index } = await openPackageIndex(pkg, password);
    expect(index.entries[0].name).toBe('old');
    expect(Array.from(decryptEntry(pkg, 0, k2))).toEqual([7, 7, 7]);
  });

  it('serializes and parses back, preserving order and codec', () => {
    const index = {
      entries: [
        { name: 'z', fileName: 'z.jxl', codec: 'jxl' as const, byteLength: 1, offset: 100 },
        { name: 'a', fileName: 'a.png', codec: 'png' as const, byteLength: 2, offset: 200 },
        { name: 'w', fileName: 'w.webp', codec: 'other' as const, byteLength: 3, offset: 300 },
        { name: 'h', fileName: 'h.heic', codec: 'heic' as const, byteLength: 4, offset: 400 },
        { name: 'v', fileName: 'v.avif', codec: 'avif' as const, byteLength: 5, offset: 500 },
      ],
    };
    const blob = serializeIndex(index, 4);
    const back = parseIndexBlob(blob, 5, 4);
    expect(back.entries).toEqual(index.entries);
  });

  it('v1-v3 index blobs (no codec byte) parse with codec defaulting to jxl', () => {
    const legacy = {
      entries: [
        { name: 'z', fileName: 'z.jxl', codec: 'jxl' as const, byteLength: 1, offset: 100 },
        { name: 'a', fileName: 'a.jxl', codec: 'jxl' as const, byteLength: 2, offset: 200 },
      ],
    };
    for (const v of [1, 2, 3]) {
      const blob = serializeIndex(legacy, v);
      const back = parseIndexBlob(blob, 2, v);
      expect(back.entries.map((e) => e.codec)).toEqual(['jxl', 'jxl']);
      expect(back.entries.map((e) => e.name)).toEqual(['z', 'a']);
    }
  });

  it('corrupt index blob -> MalformedPackageError', () => {
    const index = { entries: [{ name: 'z', fileName: 'z.jxl', codec: 'jxl' as const, byteLength: 1, offset: 100 }] };
    const blob = serializeIndex(index, 4);
    expect(() => parseIndexBlob(blob.slice(0, blob.length - 2), 1, 4)).toThrow(MalformedPackageError);
    expect(() => parseIndexBlob(blob, 5, 4)).toThrow(MalformedPackageError);
  });

  it('magic constant is 8 bytes', () => {
    expect(MAGIC.length).toBe(8);
  });

  it('codecFromFileName maps extensions to codec tags', async () => {
    const { codecFromFileName } = await import('../src/core/package.js');
    expect(codecFromFileName('a.JXL')).toBe('jxl');
    expect(codecFromFileName('a.png')).toBe('png');
    expect(codecFromFileName('a.JPG')).toBe('jpeg');
    expect(codecFromFileName('a.jpeg')).toBe('jpeg');
    expect(codecFromFileName('a.heic')).toBe('heic');
    expect(codecFromFileName('a.HEIF')).toBe('heic');
    expect(codecFromFileName('a.avif')).toBe('avif');
    expect(codecFromFileName('a.webp')).toBe('other');
    expect(codecFromFileName('noext')).toBe('other');
  });
});
