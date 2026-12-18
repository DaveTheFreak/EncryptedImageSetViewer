/**
 * Performance log for cache/worker behavior. Persisted to localStorage
 * (debounced, ring buffer) so behavior can be reviewed after a session.
 * Contains ONLY non-sensitive performance metadata: timestamps, event names,
 * timings, hit/miss flags, byte counts, worker counts. Never file names,
 * package names, passwords or image data.
 */
const KEY = 'jxlp-perflog-v1';
const MAX_ENTRIES = 1500;

/**
 * Dev mode: enabled by the "Start Dev.bat" entry point via ?dev=1 in the URL.
 * In dev mode every perf event is also echoed to the console, so a dev run
 * shows logging live. The shippable Start.bat serves the app without the
 * parameter — no console noise there.
 */
const DEV = typeof location !== 'undefined' && /[?&]dev=1\b/.test(location.search);
export function isDevMode(): boolean {
  return DEV;
}

export interface PerfEvent {
  t: number;
  ev: string;
  [k: string]: number | string | boolean | undefined;
}

let buf: PerfEvent[] = [];
let saveTimer: ReturnType<typeof setTimeout> | null = null;

try {
  const raw = localStorage.getItem(KEY);
  if (raw) buf = JSON.parse(raw) as PerfEvent[];
} catch {
  buf = [];
}

export function perfLog(ev: string, data: Record<string, number | string | boolean> = {}): void {
  if (DEV) console.log('[perf]', ev, JSON.stringify(data));
  buf.push({ t: Date.now(), ev, ...data });
  if (buf.length > MAX_ENTRIES) buf.splice(0, buf.length - MAX_ENTRIES);
  if (!saveTimer) {
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        localStorage.setItem(KEY, JSON.stringify(buf));
      } catch { /* storage blocked: keep in-memory */ }
    }, 500);
  }
}

export function getPerfLog(): PerfEvent[] {
  return buf.slice();
}

/** Flush the debounced write immediately (e.g. before the tab closes). */
export function flushPerfLog(): void {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    localStorage.setItem(KEY, JSON.stringify(buf));
  } catch { /* storage blocked: keep in-memory */ }
}

/** Plain-text dump (one JSON line per event) — easy to paste into a chat. */
export function getPerfLogText(): string {
  flushPerfLog();
  return buf.map((e) => JSON.stringify(e)).join('\n');
}

// never lose the tail of the log when the tab closes
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPerfLog);
  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPerfLog();
  });
}
