import factory from './out/jxl_enc64.js';
import { readFileSync, writeFileSync } from 'fs';
const wasmBinary = readFileSync('./out/jxl_enc64.wasm');
const wasmModule = await WebAssembly.compile(wasmBinary);
const mod = await factory({ noInitialRun: true, instantiateWasm: (imports, cb) => { const i = new WebAssembly.Instance(wasmModule, imports); cb(i); return i.exports; } });
const w = 4000, h = 3000;
const data = new Uint8ClampedArray(w*h*4);
for (let i = 0; i < w*h; i++) { data[i*4]=(i*3)%256; data[i*4+1]=(i*5)%256; data[i*4+2]=(i*7)%256; data[i*4+3]=255; }
const res = mod.encode(data, w, h, { lossless: true, quality: 100, effort: 3 });
writeFileSync('/tmp/rt.jxl', Buffer.from(res));
console.log('encoded', res.length, 'bytes');
process.exit(0);
