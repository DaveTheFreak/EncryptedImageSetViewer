/**
 * "Second time" regression tests: repeated build/open/decrypt cycles through
 * the real worker handler, repeated codec calls (incl. after a failure), and
 * session-store reuse after clear().
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { encodeJxl, decodeJxl, type RawImage } from '../src/core/jxl.js';
import { buildPackage } from '../src/core/package.js';
import { SessionStore } from '../src/core/session.js';
import { Password } from '../src/core/kdf.js';

// ---- drive the real worker module like worker.test.ts ----
type Handler = (e: MessageEvent) => void;
let handler: Handler;
const replies = new Map<number, { ok: boolean; result?: unknown; error?: string; code?: string }>();

beforeAll(async () => {
  await import('../src/worker/codec-worker.js');
  handler = (globalThis as unknown as { onmessage: Handler }).onmessage;
  (globalThis as unknown as { postMessage: (msg: unknown) => void }).postMessage = (msg) => {
    const m = msg as { id: number; ok: boolean; result?: unknown; error?: string; code?: string };
    replies.set(m.id, m);
  };
});

function send(req: Record<string, unknown>): Promise<{ ok: boolean; result?: any; error?: string; code?: string }> {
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

function img(size: number, seed: number): RawImage {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      data[i] = (x * 3 + seed) % 256;
      data[i + 1] = (y * 5 + seed) % 256;
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  return { width: size, height: size, data };
}

describe('worker handler: repeated import -> open -> decrypt -> decode -> clear cycles', () => {
  it('works identically on rounds 1, 2 and 3, and after clear', async () => {
    for (let round = 1; round <= 3; round++) {
      const src = img(20 + round, round);
      const jxl = new Uint8Array(await encodeJxl(src, { lossless: true, quality: 100, effort: 3 }));
      const pkgBuf = await buildPackage(
        [
          { name: `a${round}`, fileName: `a${round}.jxl`, codec: 'jxl' as const, data: jxl },
          { name: `b${round}`, fileName: `b${round}.jxl`, codec: 'jxl' as const, data: jxl },
        ],
        new TextEncoder().encode(`pw-${round}`),
      );
      const id = `rep-${round}`;
      const imp = await send({ type: 'importPackage', packageId: id, raw: pkgBuf });
      expect(imp.ok).toBe(true);

      const wrong = await send({ type: 'tryPassword', packageId: id, password: new TextEncoder().encode('nope') });
      expect(wrong.ok).toBe(false);
      expect(wrong.code).toBe('auth');

      const right = await send({ type: 'tryPassword', packageId: id, password: new TextEncoder().encode(`pw-${round}`) });
      expect(right.ok).toBe(true);
      expect(right.result.entries.map((e: { name: string }) => e.name)).toEqual([`a${round}`, `b${round}`]);

      for (const idx of [0, 1]) {
        const enc = await send({ type: 'decryptEntry', packageId: id, entryIndex: idx });
        expect(enc.ok).toBe(true);
        const pic = await send({ type: 'decodeJxl', buffer: enc.result.buffer });
        expect(pic.ok).toBe(true);
        expect(Array.from(pic.result.data)).toEqual(Array.from(src.data));
      }

      await send({ type: 'clear' });
      const after = await send({ type: 'decryptEntry', packageId: id, entryIndex: 0 });
      expect(after.ok).toBe(false); // wiped
    }
  }, 300000);
});

describe('codec: repeated calls and recovery after a failure', () => {
  it('encodes/decodes repeatedly without degradation', async () => {
    for (let i = 0; i < 5; i++) {
      const src = img(24 + i, i);
      const jxl = await encodeJxl(src, { lossless: true, quality: 100, effort: 3 });
      const dec = await decodeJxl(jxl);
      expect(Array.from(dec.data)).toEqual(Array.from(src.data));
    }
  }, 120000);

  it('a failed decode does not break subsequent decodes', async () => {
    const src = img(16, 99);
    const jxl = await encodeJxl(src, { lossless: true, quality: 100, effort: 3 });
    await expect(decodeJxl(new Uint8Array([1, 2, 3]).buffer)).rejects.toThrow();
    const dec = await decodeJxl(jxl); // still works
    expect(Array.from(dec.data)).toEqual(Array.from(src.data));
  }, 60000);
});

describe('session store: reuse after clear', () => {
  it('add/clear/add cycles keep working', () => {
    const s = new SessionStore();
    for (let round = 0; round < 3; round++) {
      const pw = new Password(`pw${round}`);
      s.addPassword(pw);
      expect(s.getPasswords().length).toBe(1);
      s.setKey(`k${round}`, new Uint8Array(32).fill(round));
      expect(s.getKey(`k${round}`)?.[0]).toBe(round);
      s.clear();
      expect(s.getPasswords().length).toBe(0);
      expect(s.getKey(`k${round}`)).toBeUndefined();
    }
  });
});
