# Future plans

## Tauri v2 packaging (planned)

The app is being considered for packaging as a desktop app with **Tauri v2**.

Readiness notes (already in place):

- `vite.config.ts` uses `base: './'` — relative asset paths work under Tauri's
  custom protocol / `distDir` serving.
- `index.html` ships a strict CSP (`default-src 'self'`, `script-src 'self'
  'wasm-unsafe-eval'` — required, otherwise Chromium/Firefox block ALL
  WebAssembly compilation and the JXL/HEIC/AVIF codecs cannot run; workers
  from `'self'`, `connect-src 'self' data: blob:`, `img-src 'self' data: blob:`)
  — reuse it as the Tauri `csp` in `tauri.conf.json`.
- Everything is local/offline: no network calls; WASM is inlined/bundled, so no
  `asset` protocol issues expected. Web Workers are same-origin module workers —
  supported in Tauri v2 (WebView2/WebKitGTK).
- `navigator.sendBeacon('/__shutdown')` in `src/ui/main.ts` is guarded by
  `location.hostname === 'localhost' | '127.0.0.1'` — a no-op under Tauri.
- Session savegame uses IndexedDB (`jxlp-session`) and prefs use localStorage —
  both persist per app profile in Tauri.
- WebGPU availability depends on the WebView (WebView2 = Chromium: fine, incl. the
  native JXL path; WebKitGTK: Canvas2D fallback + WASM decode — the Settings
  greying-out handles this automatically).

Open when starting the Tauri work: window size, single-instance, and whether
to keep the `vite preview` server flow for dev.
