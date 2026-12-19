import factory from './out/jxl_enc64.js';
import { readFileSync } from 'fs';
const wasmBinary = readFileSync('./out/jxl_enc64.wasm');
const wasmModule = await WebAssembly.compile(wasmBinary);
const mod = await factory({
  noInitialRun: true,
  instantiateWasm: (imports, cb) => { const inst = new WebAssembly.Instance(wasmModule, imports); cb(inst); return inst.exports; },
});
console.log('loaded. mem shared:', mod.wasmMemory?.buffer instanceof SharedArrayBuffer, 'size:', (mod.wasmMemory?.buffer.byteLength/2**30).toFixed(2)+'GB');
const w = 8256, h = 5504;
const data = new Uint8ClampedArray(w*h*4);
for (let i = 0; i < w*h; i++) { data[i*4]=i%251; data[i*4+1]=(i*7)%253; data[i*4+2]=(i*13)%241; data[i*4+3]=255; }
const t0 = Date.now();
const res = mod.encode(data, w, h, { lossless: true, quality: 100, effort: 3 }); console.log('res:', res ? res.length : 'null', 'err:', mod._jxl_last_err());
console.log('45MP lossless e3:', res ? (res.length/1e6).toFixed(1)+' MB' : 'NULL', ((Date.now()-t0)/1000).toFixed(1)+'s', '');
process.exit(0);
