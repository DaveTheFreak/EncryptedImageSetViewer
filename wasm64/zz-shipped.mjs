// load the SHIPPED files exactly like the app loader does
import factory from 'file:///D:/TOOLS/EncryptedImageSetViewer/public/jxl64/jxl_enc64.js';
import { readFileSync } from 'fs';
const wasmModule = await WebAssembly.compile(readFileSync('D:/TOOLS/EncryptedImageSetViewer/public/jxl64/jxl_enc64.wasm'));
const mod = await factory({ noInitialRun: true, instantiateWasm: (imports, cb) => { const i = new WebAssembly.Instance(wasmModule, imports); cb(i); return i.exports; } });
const w = 8256, h = 5504;
const data = new Uint8ClampedArray(w*h*4);
for (let i = 0; i < w*h; i++) { data[i*4]=i%251; data[i*4+1]=(i*7)%253; data[i*4+2]=(i*13)%241; data[i*4+3]=255; }
const t0 = Date.now();
const res = mod.encode(data, w, h, { lossless: true, quality: 100, effort: 3 });
console.log('shipped wasm64 45MP lossless e3:', res ? (res.length/1e6).toFixed(1)+' MB' : 'NULL', ((Date.now()-t0)/1000).toFixed(1)+'s');
process.exit(0);
