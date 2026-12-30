import { performance } from 'node:perf_hooks';

/**
 * `node:sqlite` is synchronous and every `await` between statements only moves through microtasks, so a transaction made of
 * many statements plus the JS that decodes their rows runs as ONE macrotask: timers, HTTP and SSE wait for all of it
 * (measured on a 280-message conversation: stretches of 400-1300 ms of which SQL itself was 44-110 ms).
 *
 * `yieldIfSliceExceeded` is called before each statement. It tracks how long the current macrotask has been running and,
 * past `sliceMs`, hands the loop back with setImmediate. The pool lock is held across the yield, so statements stay
 * serialized; only unrelated work (timers, I/O callbacks) gets to run in between. Disabled with VIPER_SQLITE_SLICE_MS=0.
 */
export const DEFAULT_SLICE_MS = 10;

export class TimeSlicer {
  private sliceStart = 0;

  constructor(private readonly sliceMs: number) {}

  /** Resolves immediately while the current macrotask is young, otherwise after one trip through the event loop. */
  async yieldIfSliceExceeded(): Promise<void> {
    if (this.sliceMs <= 0) return;
    const now = performance.now();
    if (this.sliceStart === 0) { this.arm(now); return; }
    if (now - this.sliceStart < this.sliceMs) return;
    await new Promise<void>(resolve => setImmediate(resolve));
    // The reset scheduled by arm() ran before this callback, so the next statement starts a fresh slice.
    this.arm(performance.now());
  }

  private arm(now: number): void {
    this.sliceStart = now;
    setImmediate(() => { this.sliceStart = 0; });
  }
}

export function sliceMsFromEnv(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env['VIPER_SQLITE_SLICE_MS']?.trim();
  if (raw === undefined || raw === '') return DEFAULT_SLICE_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_SLICE_MS;
}
