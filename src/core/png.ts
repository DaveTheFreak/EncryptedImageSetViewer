/**
 * Minimal PNG encoder producing lossless 8-bit RGBA PNGs: filter 0 per
 * scanline, zlib stream compressed with the platform's deflate
 * (CompressionStream, available in browsers, workers and Node >= 18).
 * Pure byte-level code apart from that one stream, unit-testable in Node.
 */
import type { RawImage } from './jxl.js';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

/**
 * zlib stream (deflate) of the raw scanlines via the platform compressor.
 * Lossless; 'deflate' (not 'deflate-raw'/'gzip') is the zlib wrapper PNG's
 * IDAT chunk requires. The input is streamed, not copied.
 */
async function zlibDeflate(raw: Uint8Array): Promise<Uint8Array> {
  // CompressionStream: Chrome/Edge 80+, Firefox 113+, Safari 16.4+. On older
  // browsers fall back to stored (uncompressed) deflate blocks — still a
  // valid, lossless zlib stream, just larger.
  if (typeof CompressionStream === 'undefined') return zlibStored(raw);
  const cs = new CompressionStream('deflate');
  const body = new Response(raw as BufferSource).body;
  if (!body) throw new Error('no stream for PNG compression');
  const compressed = await new Response(body.pipeThrough(cs)).arrayBuffer();
  return new Uint8Array(compressed);
}

/** zlib stream of stored (uncompressed) deflate blocks — lossless fallback for browsers without CompressionStream. */
function zlibStored(raw: Uint8Array): Uint8Array {
  const blockCount = Math.max(1, Math.ceil(raw.length / 65535));
  const out = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
  const view = new DataView(out.buffer);
  out[0] = 0x78; // CMF: deflate, 32K window
  out[1] = 0x01; // FLG: check bits valid, no compression
  let pos = 2;
  let offset = 0;
  while (offset < raw.length || (raw.length === 0 && offset === 0)) {
    const len = Math.min(65535, raw.length - offset);
    const isLast = offset + len >= raw.length;
    out[pos++] = isLast ? 0x01 : 0x00; // BFINAL, BTYPE=00 (stored)
    view.setUint16(pos, len, true); pos += 2;
    view.setUint16(pos, ~len & 0xffff, true); pos += 2;
    out.set(raw.subarray(offset, offset + len), pos);
    pos += len;
    offset += len;
    if (raw.length === 0) break;
  }
  let a = 1;
  let b = 0;
  for (let i = 0; i < raw.length; i++) {
    a = (a + raw[i]) % 65521;
    b = (b + a) % 65521;
  }
  view.setUint32(pos, ((b << 16) | a) >>> 0, false);
  return out.subarray(0, pos + 4);
}

/** Encode RGBA pixels to a lossless compressed 8-bit PNG file (in memory). */
export async function encodePng(image: RawImage): Promise<Uint8Array> {
  const { width, height, data } = image;
  if (width <= 0 || height <= 0 || data.length !== width * height * 4) {
    throw new Error('invalid image for PNG encoding');
  }
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts = [
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', await zlibDeflate(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
