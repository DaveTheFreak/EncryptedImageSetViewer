/**
 * Per-format pixel-dimension sniffers: read width/height straight from image
 * file headers without decoding. Each supported format owns its sniffer here;
 * the central format registry (formats.ts) wires them to codecs, and
 * imageDimensionsFromBytes() below is the try-everything dispatcher (kept for
 * tests and generic probing). All return null for unknown/truncated headers.
 *
 * For ISO-BMFF files (AVIF/HEIC) an optional `tail` (the last chunk of the
 * file) can be supplied: many encoders place the `meta` box after the huge
 * `mdat`, so the dimensions are only findable in the tail.
 */

export interface Dims {
  width: number;
  height: number;
}

/** PNG: 8-byte signature, then IHDR width/height. */
export function sniffPng(bytes: Uint8Array): Dims | null {
  if (bytes.length < 24) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  return null;
}

/** GIF: 'GIF8', little-endian u16 at offset 6. */
export function sniffGif(bytes: Uint8Array): Dims | null {
  if (bytes.length < 24) return null;
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  }
  return null;
}

/** BMP: 'BM', little-endian i32 at offset 18. */
export function sniffBmp(bytes: Uint8Array): Dims | null {
  if (bytes.length < 24) return null;
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: dv.getUint32(18, true), height: Math.abs(dv.getInt32(22, true)) };
  }
  return null;
}

/** WebP RIFF....WEBP: VP8/VP8L/VP8X chunk headers. */
export function sniffWebP(bytes: Uint8Array): Dims | null {
  if (bytes.length < 30) return null;
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8 ') return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
    if (chunk === 'VP8L') {
      const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24];
      return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
    }
    if (chunk === 'VP8X') {
      return { width: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)), height: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) };
    }
  }
  return null;
}

/**
 * AVIF/HEIC (ISO BMFF): 'ftyp' box at offset 4, dimensions in the largest
 * ispe box under meta/iprp/ipco (the primary image, not the thumbnail).
 * `tail` = last chunk of the file for encoders that put meta after mdat.
 */
export function sniffIsoBmff(bytes: Uint8Array, tail?: Uint8Array): Dims | null {
  if (bytes.length < 12) return null;
  if (!(bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70)) return null; // 'ftyp'
  return ispeFromBoxes(bytes) ?? (tail ? ispeFromTail(tail) : null);
}

/** JPEG: scan segments for a SOF marker (C0-CF except C4, C8, CC). */
export function sniffJpeg(bytes: Uint8Array): Dims | null {
  if (bytes.length < 24) return null;
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) { i++; continue; }
    const marker = bytes[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { width: dv.getUint16(i + 7), height: dv.getUint16(i + 5) };
    }
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return null;
}

/** Try every known format sniffer (generic probing; the app itself goes through the format registry). */
export function imageDimensionsFromBytes(bytes: Uint8Array, tail?: Uint8Array): Dims | null {
  if (bytes.length < 24) return null;
  return sniffPng(bytes) ?? sniffGif(bytes) ?? sniffBmp(bytes) ?? sniffWebP(bytes) ?? sniffIsoBmff(bytes, tail) ?? sniffJpeg(bytes);
}

/** Locate a child box of the given 4CC type within [start, end). fullBoxHeader skips version/flags bytes of FullBox containers (meta, ispe). */
function findChildBox(bytes: Uint8Array, start: number, end: number, type: string, fullBoxHeader = 0): { contentStart: number; contentEnd: number } | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    let size = dv.getUint32(pos, false);
    let headerLen = 8;
    if (size === 1) {
      if (pos + 16 > end) return null;
      const large = dv.getBigUint64(pos + 8, false);
      if (large > BigInt(end - pos)) return null;
      size = Number(large);
      headerLen = 16;
    } else if (size === 0) {
      size = end - pos; // box extends to the end
    }
    if (size < headerLen || pos + size > end) return null;
    const t = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    if (t === type) return { contentStart: pos + headerLen + fullBoxHeader, contentEnd: pos + size };
    pos += size;
  }
  return null;
}

/**
 * Scan a file tail for an ispe box (meta may sit after a multi-MB mdat in
 * HEIC/AVIF files). A candidate must have a sane box size and plausible
 * dimensions; the largest one wins (the primary image, not the thumbnail).
 * Best-effort hint only.
 */
function ispeFromTail(tail: Uint8Array): Dims | null {
  const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let best: Dims | null = null;
  for (let i = 4; i + 16 <= tail.length; i++) {
    if (tail[i] === 0x69 && tail[i + 1] === 0x73 && tail[i + 2] === 0x70 && tail[i + 3] === 0x65) { // 'ispe'
      const boxSize = dv.getUint32(i - 4, false);
      if (boxSize < 20 || boxSize > 4096) continue;
      const width = dv.getUint32(i + 8, false);
      const height = dv.getUint32(i + 12, false);
      if (width >= 1 && width <= 100000 && height >= 1 && height <= 100000) {
        if (!best || width * height > best.width * best.height) best = { width, height };
      }
    }
  }
  return best;
}

/** AVIF/HEIC dimensions from the ispe property boxes under meta/iprp/ipco. */
function ispeFromBoxes(bytes: Uint8Array): Dims | null {
  try {
    const meta = findChildBox(bytes, 0, bytes.length, 'meta', 4);
    if (!meta) return null;
    const iprp = findChildBox(bytes, meta.contentStart, meta.contentEnd, 'iprp');
    if (!iprp) return null;
    const ipco = findChildBox(bytes, iprp.contentStart, iprp.contentEnd, 'ipco');
    if (!ipco) return null;
    // collect ALL ispe boxes in ipco: HEIC files list the thumbnail's ispe
    // first; the primary image is the largest
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let best: Dims | null = null;
    let pos = ipco.contentStart;
    while (pos + 8 <= ipco.contentEnd) {
      const size = dv.getUint32(pos, false);
      if (size < 8 || pos + size > ipco.contentEnd) break;
      const t = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
      if (t === 'ispe' && pos + 8 + 4 + 8 <= pos + size) {
        const width = dv.getUint32(pos + 12, false);
        const height = dv.getUint32(pos + 16, false);
        if (width >= 1 && width <= 100000 && height >= 1 && height <= 100000) {
          if (!best || width * height > best.width * best.height) best = { width, height };
        }
      }
      pos += size;
    }
    return best;
  } catch {
    return null;
  }
}
