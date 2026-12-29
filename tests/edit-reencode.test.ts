// @vitest-environment jsdom
/**
 * Edit Set + "Convert to JPEG XL": resolveReencodeAll decides whether existing
 * set entries are reused bit-exact or everything is re-encoded.
 */
import { describe, it, expect } from 'vitest';
import { resolveReencodeAll } from '../src/ui/encrypt-view.js';

const entry = (codec: string) => ({ file: null, entry: { codec: codec as never } });
const newFile = { file: {} as File, entry: undefined };

describe('resolveReencodeAll (Edit Set re-encode decision)', () => {
  it('is a no-op outside Edit Set or outside JXL mode', () => {
    expect(resolveReencodeAll('store', true, false, [entry('jxl'), newFile])).toEqual({ reEncodeAll: false, forced: false });
    expect(resolveReencodeAll('jxl', false, false, [newFile])).toEqual({ reEncodeAll: false, forced: false });
  });

  it('user-ticked re-encode all is respected and never "forced"', () => {
    expect(resolveReencodeAll('jxl', true, true, [entry('jxl'), newFile])).toEqual({ reEncodeAll: true, forced: false });
  });

  it('all-JXL set + new files: only new files are encoded (default off)', () => {
    expect(resolveReencodeAll('jxl', true, false, [entry('jxl'), entry('jxl'), newFile])).toEqual({ reEncodeAll: false, forced: false });
  });

  it('non-JXL set + new files added: re-encode all is forced on', () => {
    expect(resolveReencodeAll('jxl', true, false, [entry('png'), newFile])).toEqual({ reEncodeAll: true, forced: true });
    expect(resolveReencodeAll('jxl', true, false, [entry('png'), entry('png'), newFile])).toEqual({ reEncodeAll: true, forced: true });
  });

  it('non-JXL set without new files (reorder/trim): reused as-is', () => {
    expect(resolveReencodeAll('jxl', true, false, [entry('png'), entry('png')])).toEqual({ reEncodeAll: false, forced: false });
  });

  it('pure Encrypt Set (no existing entries): nothing to reuse', () => {
    expect(resolveReencodeAll('jxl', true, false, [newFile, newFile])).toEqual({ reEncodeAll: false, forced: false });
  });
});
