// JS glue: expose Module.encode(data, width, height, options) like jsquash's jxl_enc.
// memory64 ABI: pointers cross the boundary as BigInt; HEAPU8.set accepts Number offsets.
Module['encode'] = function (data, width, height, options) {
  try {
    const lossless = options && options.lossless ? 1 : 0;
    const quality = options && typeof options.quality === 'number' ? options.quality : 90;
    const effort = options && typeof options.effort === 'number' ? options.effort : 7;
    const inPtr = Number(Module['_jxl_alloc'](BigInt(data.byteLength)));
    HEAPU8.set(data, inPtr);
    const ptr = Number(Module['_jxl_encode64'](width, height, lossless, quality, effort));
    if (!ptr) return null;
    const size = Number(Module['_jxl_out_size']());
    const out = new Uint8Array(size);
    out.set(HEAPU8.subarray(ptr, ptr + size));
    Module['_jxl_free_out']();
    return out;
  } catch (e) {
    return null;
  }
};
