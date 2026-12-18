/**
 * .jxlp package format (custom, versioned, byte-precise).
 *
 * Layout v1 (all integers big-endian):
 *   [8-byte magic][u16 version=1][u32 image count][16-byte Argon2id salt]
 *   [24-byte index nonce][u32 index ciphertext length][index ciphertext]
 *   then per image:
 *   [24-byte entry nonce][u64 ciphertext length][entry ciphertext]
 *
 * Layout v2 adds an optional encrypted thumbnail (low-res JXL of one image)
 * right after the salt:
 *   [8-byte magic][u16 version=2][u32 image count][16-byte Argon2id salt]
 *   [u8 thumbnail flag][if 1: 24-byte thumb nonce][u64 thumb ciphertext length]
 *   [thumb ciphertext]
 *   [24-byte index nonce][u32 index ciphertext length][index ciphertext]
 *   then per image:
 *   [24-byte entry nonce][u64 ciphertext length][entry ciphertext]
 *
 * Layout v3 is byte-identical to v2 but binds the header as AEAD associated
 * data (AAD = magic || version || image count || salt || thumbnail flag), so
 * header tampering fails authentication instead of being silently accepted.
 * v1/v2 packages were written without AAD and remain readable (legacy path).
 *
 * Layout v4 keeps the v3 container (with AAD) but adds one codec byte per
 * index entry, so entries can be stored in place (original PNG/JPEG/... bytes,
 * no re-encode) as well as converted to JPEG XL:
 *
 *   Index blob v4 per entry:
 *     [u16 name length][name utf8][u16 file name length][file name utf8]
 *     [u8 codec: 0=jxl 1=png 2=jpeg 3=other 4=heic 5=avif][u64 plaintext byte length]
 *     [u64 ciphertext offset in file]
 *
 * v1-v3 index blobs have no codec byte; those entries are all JPEG XL.
 *
 * Index blob (plaintext, encrypted as a whole):
 *   [u32 entry count]
 *   per entry (display order = package order):
 *     [u16 name length][name utf8][u16 file name length][file name utf8]
 *     [u64 plaintext byte length][u64 ciphertext offset in file]
 *
 * Cipher: XChaCha20-Poly1305, fresh random 24-byte nonce per encryption,
 * never reused under the same key. No plaintext anywhere in the package.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { randomBytes } from '@noble/ciphers/utils.js';
import { ByteReader, ByteWriter, utf8Encode, utf8Decode } from './bytes.js';
import { AuthenticationError, MalformedPackageError } from './errors.js';
import { deriveKey, SALT_LENGTH, KEY_LENGTH } from './kdf.js';
import { type EntryCodec, codecFromFileName } from './formats.js';

export const MAGIC = new Uint8Array([0x4a, 0x58, 0x4c, 0x50, 0x41, 0x52, 0x4b, 0x00]); // "JXLPARK\0"
export const FORMAT_VERSION = 4; // written by this app; v1-v3 still readable (legacy)
export const SUPPORTED_VERSIONS = [1, 2, 3, 4] as const;

// re-exported here so existing imports from package.js keep working
export { codecFromFileName };
export type { EntryCodec };

// codec tag <-> index byte mapping (order is part of the v4 format)
const CODEC_TO_BYTE: Record<EntryCodec, number> = { jxl: 0, png: 1, jpeg: 2, other: 3, heic: 4, avif: 5 };
const BYTE_TO_CODEC: readonly EntryCodec[] = ['jxl', 'png', 'jpeg', 'other', 'heic', 'avif'];
export const NONCE_LENGTH = 24;
export const HEADER_LENGTH = 8 + 2 + 4 + SALT_LENGTH; // magic, version, count, salt

/**
 * AAD bound into every AEAD operation of v3 packages: the fixed header fields
 * that precede the first encrypted payload. v1/v2 packages predate AAD and
 * use null (legacy read path).
 */
export function headerAad(version: number, imageCount: number, salt: Uint8Array, thumbFlag: number): Uint8Array {
  const w = new ByteWriter();
  w.bytes(MAGIC);
  w.u16(version);
  w.u32(imageCount);
  w.bytes(salt);
  if (version >= 2) w.u8(thumbFlag);
  return w.toUint8Array();
}

export interface PackageIndexEntry {
  /** Display name (encrypted in the package, revealed after open). */
  name: string;
  /** Original file name. */
  fileName: string;
  /** How the plaintext bytes are encoded (v4; v1-v3 entries are always 'jxl'). */
  codec: EntryCodec;
  /** Plaintext byte length. */
  byteLength: number;
  /** Offset of this entry's ciphertext within the package file. */
  offset: number;
}

export interface PackageIndex {
  entries: PackageIndexEntry[];
}

export interface PackageEntryLocation {
  nonce: Uint8Array;
  cipherOffset: number;
  cipherLength: number;
}

export interface ParsedPackage {
  version: number;
  imageCount: number;
  salt: Uint8Array;
  /** v3: header AAD used for all AEAD operations; null for legacy v1/v2. */
  aad: Uint8Array | null;
  /** v2 only: encrypted thumbnail (low-res JXL), null when absent. */
  thumb: PackageEntryLocation | null;
  indexNonce: Uint8Array;
  indexCipher: Uint8Array;
  indexCipherOffset: number;
  entries: PackageEntryLocation[];
  raw: ArrayBuffer;
}

export interface PackageImageInput {
  name: string;
  fileName: string;
  /** Stored bytes (JXL when converted, original file bytes when stored in place). */
  codec: EntryCodec;
  data: Uint8Array;
}

function encrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array | null): Uint8Array {
  return xchacha20poly1305(key, nonce, aad ?? undefined).encrypt(plaintext);
}

function decrypt(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array | null): Uint8Array {
  try {
    return xchacha20poly1305(key, nonce, aad ?? undefined).decrypt(ciphertext);
  } catch {
    throw new AuthenticationError();
  }
}

/** Serialize the index blob (plaintext form). v4 adds the per-entry codec byte. */
export function serializeIndex(index: PackageIndex, version: number = FORMAT_VERSION): Uint8Array {
  const w = new ByteWriter();
  w.u32(index.entries.length);
  for (const e of index.entries) {
    const name = utf8Encode(e.name);
    const fileName = utf8Encode(e.fileName);
    if (name.length > 0xffff || fileName.length > 0xffff) {
      throw new MalformedPackageError('index entry name too long');
    }
    w.u16(name.length).bytes(name);
    w.u16(fileName.length).bytes(fileName);
    if (version >= 4) w.u8(CODEC_TO_BYTE[e.codec] ?? 3);
    w.u64(e.byteLength).u64(e.offset);
  }
  return w.toUint8Array();
}

/** Parse a decrypted index blob. Throws MalformedPackageError on corruption. v1-v3 blobs carry no codec byte — entries default to 'jxl'. */
export function parseIndexBlob(blob: Uint8Array, expectedCount: number, version = 1): PackageIndex {
  try {
    const r = new ByteReader(blob);
    const count = r.u32();
    if (count !== expectedCount) {
      throw new MalformedPackageError('index count mismatch');
    }
    const entries: PackageIndexEntry[] = [];
    for (let i = 0; i < count; i++) {
      const nameLen = r.u16();
      const name = utf8Decode(r.bytes(nameLen));
      const fileNameLen = r.u16();
      const fileName = utf8Decode(r.bytes(fileNameLen));
      let codec: EntryCodec = 'jxl'; // legacy default for v1-v3
      if (version >= 4) {
        const b = r.u8();
        codec = BYTE_TO_CODEC[b] ?? (() => { throw new MalformedPackageError('unknown codec byte'); })();
      }
      const byteLength = Number(r.u64());
      const offset = Number(r.u64());
      entries.push({ name, fileName, codec, byteLength, offset });
    }
    if (r.remaining !== 0) {
      throw new MalformedPackageError('trailing bytes in index blob');
    }
    return { entries };
  } catch (err) {
    if (err instanceof MalformedPackageError) throw err;
    if (err instanceof AuthenticationError) throw err;
    throw new MalformedPackageError('corrupt index blob');
  }
}

/**
 * Parse the package header and entry locations without decrypting anything.
 * Throws MalformedPackageError on any structural problem.
 */
export function parsePackage(buf: ArrayBuffer): ParsedPackage {
  try {
    const r = new ByteReader(buf);
    const magic = r.bytes(8);
    for (let i = 0; i < 8; i++) {
      if (magic[i] !== MAGIC[i]) throw new MalformedPackageError('bad magic');
    }
    const version = r.u16();
    if (!SUPPORTED_VERSIONS.includes(version as 1 | 2 | 3 | 4)) throw new MalformedPackageError(`unsupported version ${version}`);
    const imageCount = r.u32();
    const salt = r.bytes(SALT_LENGTH);
    let thumbFlag = 0;
    let thumb: PackageEntryLocation | null = null;
    if (version >= 2) {
      thumbFlag = r.u8();
      if (thumbFlag !== 0 && thumbFlag !== 1) throw new MalformedPackageError('bad thumbnail flag');
      if (thumbFlag === 1) {
        const nonce = r.bytes(NONCE_LENGTH);
        const cipherLength = r.u64();
        if (cipherLength > BigInt(Number.MAX_SAFE_INTEGER)) throw new MalformedPackageError('thumbnail too large');
        const cipherOffset = r.position;
        r.bytes(Number(cipherLength));
        thumb = { nonce, cipherOffset, cipherLength: Number(cipherLength) };
      }
    }
    const indexNonce = r.bytes(NONCE_LENGTH);
    const indexCipherLength = r.u32();
    const indexCipherOffset = r.position;
    const indexCipher = r.bytes(indexCipherLength);
    const entries: PackageEntryLocation[] = [];
    for (let i = 0; i < imageCount; i++) {
      const nonce = r.bytes(NONCE_LENGTH);
      const cipherLength = r.u64();
      if (cipherLength > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new MalformedPackageError('entry too large');
      }
      const cipherOffset = r.position;
      r.bytes(Number(cipherLength)); // bounds-check the entry ciphertext
      entries.push({ nonce, cipherOffset, cipherLength: Number(cipherLength) });
    }
    if (r.remaining !== 0) throw new MalformedPackageError('trailing bytes in package');
    return {
      version,
      imageCount,
      salt,
      // v3+ binds the header as AAD; v1/v2 predate AAD and stay on the legacy path
      aad: version >= 3 ? headerAad(version, imageCount, salt, thumbFlag) : null,
      thumb,
      indexNonce,
      indexCipher,
      indexCipherOffset,
      entries,
      raw: buf,
    };
  } catch (err) {
    if (err instanceof MalformedPackageError) throw err;
    throw new MalformedPackageError('truncated package');
  }
}

/**
 * Derive the key for a package from a password and decrypt + parse the index.
 * Throws AuthenticationError on wrong password, MalformedPackageError on corruption.
 */
export async function openPackageIndex(pkg: ParsedPackage, password: Uint8Array): Promise<{ key: Uint8Array; index: PackageIndex }> {
  const key = await deriveKey(password, pkg.salt);
  try {
    const blob = decrypt(key, pkg.indexNonce, pkg.indexCipher, pkg.aad);
    const index = parseIndexBlob(blob, pkg.imageCount, pkg.version);
    return { key, index };
  } catch (err) {
    if (err instanceof AuthenticationError || err instanceof MalformedPackageError) {
      throw err;
    }
    throw new AuthenticationError();
  }
}

/** Decrypt a single image entry. Throws AuthenticationError on tampering/wrong key. */
export function decryptEntry(pkg: ParsedPackage, entryIndex: number, key: Uint8Array): Uint8Array {
  const loc = pkg.entries[entryIndex];
  if (!loc) throw new MalformedPackageError('entry index out of range');
  const view = new Uint8Array(pkg.raw, loc.cipherOffset, loc.cipherLength);
  return decrypt(key, loc.nonce, view, pkg.aad);
}

/** Decrypt the v2 thumbnail (low-res JXL). Throws MalformedPackageError if absent. */
export function decryptThumbnail(pkg: ParsedPackage, key: Uint8Array): Uint8Array {
  if (!pkg.thumb) throw new MalformedPackageError('package has no thumbnail');
  const view = new Uint8Array(pkg.raw, pkg.thumb.cipherOffset, pkg.thumb.cipherLength);
  return decrypt(key, pkg.thumb.nonce, view, pkg.aad);
}

/**
 * Build a complete .jxlp package (format v4) from stored images and a password.
 * Optional thumbnail: low-res JXL bytes stored in its own encrypted slot.
 * Fresh random salt and fresh nonces for thumbnail, index and every entry.
 * The header is bound as AAD into every AEAD operation.
 */
export async function buildPackage(images: PackageImageInput[], password: Uint8Array, thumbnail?: Uint8Array): Promise<ArrayBuffer> {
  if (images.length === 0) throw new MalformedPackageError('package needs at least one image');
  if (images.length > 0xffffffff) throw new MalformedPackageError('too many images');

  const salt = randomBytes(SALT_LENGTH);
  const key = await deriveKey(password, salt);
  const aad = headerAad(FORMAT_VERSION, images.length, salt, thumbnail ? 1 : 0);

  // Fixed-size prefix (v3): header + thumb flag [+ thumb nonce/len/ct] + index
  // nonce + u32 index length. Entry offsets are recorded against this prefix.
  let fixedPrefix = HEADER_LENGTH + 1 + NONCE_LENGTH + 4;
  let thumbLayout: { nonce: Uint8Array; cipher: Uint8Array } | null = null;
  if (thumbnail) {
    const nonce = randomBytes(NONCE_LENGTH);
    const cipher = encrypt(key, nonce, thumbnail, aad);
    thumbLayout = { nonce, cipher };
    fixedPrefix += NONCE_LENGTH + 8 + cipher.length;
  }
  let offset = fixedPrefix;
  const entryLayouts: { nonce: Uint8Array; cipher: Uint8Array; offset: number }[] = [];
  for (const img of images) {
    const nonce = randomBytes(NONCE_LENGTH);
    const cipher = encrypt(key, nonce, img.data, aad);
    entryLayouts.push({ nonce, cipher, offset });
    offset += NONCE_LENGTH + 8 + cipher.length;
  }

  const index: PackageIndex = {
    entries: images.map((img, i) => ({
      name: img.name,
      fileName: img.fileName,
      codec: img.codec,
      byteLength: img.data.length,
      offset: entryLayouts[i].offset + NONCE_LENGTH + 8,
    })),
  };
  const indexNonce = randomBytes(NONCE_LENGTH);
  const indexCipher = encrypt(key, indexNonce, serializeIndex(index, FORMAT_VERSION), aad);

  const w = new ByteWriter();
  w.bytes(MAGIC);
  w.u16(FORMAT_VERSION);
  w.u32(images.length);
  w.bytes(salt);
  if (thumbLayout) {
    w.u8(1);
    w.bytes(thumbLayout.nonce);
    w.u64(thumbLayout.cipher.length);
    w.bytes(thumbLayout.cipher);
  } else {
    w.u8(0);
  }
  w.bytes(indexNonce);
  w.u32(indexCipher.length);
  w.bytes(indexCipher);
  for (const e of entryLayouts) {
    w.bytes(e.nonce);
    w.u64(e.cipher.length);
    w.bytes(e.cipher);
  }
  return w.toArrayBuffer();
}

export { KEY_LENGTH };
