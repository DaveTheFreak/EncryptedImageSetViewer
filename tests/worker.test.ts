/**
 * Drives the real worker module's message handler in Node (the same code
 * that runs in the browser Web Worker) through the full import flow:
 * importPackage -> tryPassword (wrong, then right) -> getImage -> buildPackage.
 * encodeSource is browser-only (createImageBitmap) and covered by the app.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { encodeJxl, type RawImage } from '../src/core/jxl.js';
import { buildPackage } from '../src/core/package.js';

type Handler = (e: MessageEvent) => void;
let handler: Handler;
const replies = new Map<number, { ok: boolean; result?: unknown; error?: string; code?: string }>();

beforeAll(async () => {
  await import('../src/worker/codec-worker.js');
  handler = (globalThis as unknown as { onmessage: Handler }).onmessage;
  expect(handler).toBeTypeOf('function');
  (globalThis as unknown as { postMessage: (msg: unknown) => void }).postMessage = (msg) => {
    const m = msg as { id: number; ok: boolean; result?: unknown; error?: string; code?: string };
    replies.set(m.id, m);
  };
});

interface Reply {
  ok: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result?: any;
  error?: string;
  code?: string;
}

function send(req: Record<string, unknown>): Promise<Reply> {
  const id = Math.floor(Math.random() * 1e9);
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      const r = replies.get(id);
      if (r) {
        clearInterval(poll);
        replies.delete(id);
        resolve(r);
      }
    }, 5);
    handler({ data: { ...req, id } } as MessageEvent);
  });
}

function img(size: number): RawImage {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      data[i] = x * 4;
      data[i + 1] = y * 4;
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  return { width: size, height: size, data };
}

describe('worker message protocol', () => {
  it('full flow: build -> import -> wrong pw -> right pw -> getImage', async () => {
    const src = img(24);
    const jxl = new Uint8Array(await encodeJxl(src, { lossless: true, quality: 100, effort: 5 }));
    const pkgBuf = await buildPackage(
      [
        { name: 'one', fileName: 'one.jxl', codec: 'jxl', data: jxl },
        { name: 'two', fileName: 'two.jxl', codec: 'jxl', data: jxl },
      ],
      new TextEncoder().encode('pw123'),
    );

    const imp = await send({ type: 'importPackage', packageId: 'w1', raw: pkgBuf });
    expect(imp.ok).toBe(true);
    expect((imp.result as { count: number }).count).toBe(2);

    const wrong = await send({ type: 'tryPassword', packageId: 'w1', password: new TextEncoder().encode('nope') });
    expect(wrong.ok).toBe(false);
    expect(wrong.code).toBe('auth');

    const right = await send({ type: 'tryPassword', packageId: 'w1', password: new TextEncoder().encode('pw123') });
    expect(right.ok).toBe(true);
    expect((right.result as { entries: { name: string }[] }).entries.map((e) => e.name)).toEqual(['one', 'two']);

    // store decrypts, compute decodes
    const enc = await send({ type: 'decryptEntry', packageId: 'w1', entryIndex: 1 });
    expect(enc.ok).toBe(true);
    const pic = await send({ type: 'decodeJxl', buffer: (enc.result as { buffer: ArrayBuffer }).buffer });
    expect(pic.ok).toBe(true);
    const image = pic.result as { width: number; height: number; data: Uint8ClampedArray };
    expect(image.width).toBe(24);
    expect(Array.from(image.data)).toEqual(Array.from(src.data));

    // decodeAndPng produces a valid PNG
    const png = await send({ type: 'decodeAndPng', buffer: (enc.result as { buffer: ArrayBuffer }).buffer });
    expect(png.ok).toBe(true);
    const pngBuf = new Uint8Array((png.result as { buffer: ArrayBuffer }).buffer);
    expect(pngBuf[0]).toBe(0x89);
    expect(pngBuf[1]).toBe(0x50);

    await send({ type: 'clear' });
    const after = await send({ type: 'decryptEntry', packageId: 'w1', entryIndex: 0 });
    expect(after.ok).toBe(false); // state wiped
  }, 120000);

  it('malformed package reports malformed, not auth', async () => {
    const bad = await send({ type: 'importPackage', packageId: 'w2', raw: new Uint8Array([1, 2, 3]).buffer });
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe('malformed');
  });

  it('loose jxl wraps and decodes', async () => {
    const src = img(16);
    const jxl = await encodeJxl(src, { lossless: true, quality: 100, effort: 3 });
    const wrap = await send({ type: 'wrapLoose', packageId: 'w3', raw: jxl });
    expect(wrap.ok).toBe(true);
    const loose = await send({ type: 'readLoose', packageId: 'w3' });
    expect(loose.ok).toBe(true);
    const pic = await send({ type: 'decodeJxl', buffer: (loose.result as { buffer: ArrayBuffer }).buffer });
    expect(pic.ok).toBe(true);
    expect(Array.from((pic.result as { data: Uint8ClampedArray }).data)).toEqual(Array.from(src.data));
  }, 60000);
});
