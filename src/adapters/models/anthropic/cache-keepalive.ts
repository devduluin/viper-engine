import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { ModelUsage } from '../../../contracts/models/usage.js';

/**
 * Keeps the 5-minute prompt cache warm while a run waits for something slow (a long tool, sub-agents, an approval).
 * Measured 2026-12-23..25 on Opus: 14 waits of 5-15 minutes inside a run rewrote 1.93M cached tokens at 1.25x the input
 * price; reading the same prefix costs 0.1x and restarts its lifetime. A ping is the last request again with one output
 * token, so it reads exactly the entry the next call needs.
 */
export interface CacheKeepAliveOptions {
  /** Pings per wait (0 = off). Three cover about 17 minutes; longer waits cost more to hold than they are likely to save. */
  readonly maxPings: number;
  /** False once the run has ended or was cancelled: nothing will read the cache again. A failing lookup counts as ended. */
  readonly runActive: (runId: string) => Promise<boolean>;
  readonly intervalMs?: number;
  /** Prefixes below this size are cheaper to rewrite than to watch. */
  readonly minTokens?: number;
  readonly onPing?: (event: CacheKeepAliveEvent) => void;
}

export interface CacheKeepAliveEvent {
  readonly runId: string;
  readonly ping: number;
  readonly ok: boolean;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export type CachePing = (params: BetaMessageStreamParams, signal: AbortSignal) => Promise<ModelUsage>;

interface Watch {
  readonly runId: string;
  readonly params: BetaMessageStreamParams;
  readonly stop: AbortController;
  pings: number;
  timer?: NodeJS.Timeout;
}

/** Measured: 302 s between two request starts still hit, 307 s missed. Four minutes leaves room for a slow ping. */
const INTERVAL_MS = 240_000;
const MIN_TOKENS = 20_000;
const MAX_WATCHES = 32;

function pingEvent(watch: Watch, usage: ModelUsage | undefined): CacheKeepAliveEvent {
  return { runId: watch.runId, ping: watch.pings, ok: usage !== undefined,
    cacheReadTokens: usage?.cacheReadTokens ?? 0, cacheWriteTokens: usage?.cacheWriteTokens ?? 0 };
}

export class PromptCacheKeepAlive {
  private readonly watches = new Map<string, Watch>();

  constructor(private readonly options: CacheKeepAliveOptions, private readonly ping: CachePing) {
    if (!Number.isSafeInteger(options.maxPings) || options.maxPings < 0) throw new RangeError('Invalid keep-alive ping count');
  }

  get size(): number { return this.watches.size; }

  /** Watch a run after a call that ended in tool calls. `elapsedMs`: time since that request started. */
  arm(runId: string, params: BetaMessageStreamParams, usage: ModelUsage, elapsedMs: number): void {
    this.disarm(runId);
    const cached = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    if (this.options.maxPings === 0 || cached < (this.options.minTokens ?? MIN_TOKENS)) return;
    const watch: Watch = { runId, params: { ...params, max_tokens: 1 }, stop: new AbortController(), pings: 0 };
    this.watches.set(runId, watch);
    this.schedule(watch, elapsedMs);
    if (this.watches.size > MAX_WATCHES) this.disarm(this.watches.keys().next().value!);
  }

  /** The run called the model again (or is no longer worth watching): stop its timer and any ping in flight. */
  disarm(runId: string): void {
    const watch = this.watches.get(runId);
    if (watch === undefined) return;
    this.watches.delete(runId);
    clearTimeout(watch.timer);
    watch.stop.abort();
  }

  private schedule(watch: Watch, elapsedMs: number): void {
    const wait = Math.max(0, (this.options.intervalMs ?? INTERVAL_MS) - elapsedMs);
    watch.timer = setTimeout(() => { void this.fire(watch); }, wait);
    watch.timer.unref(); // never keeps the process alive
  }

  private async fire(watch: Watch): Promise<void> {
    const { signal } = watch.stop;
    const active = await this.options.runActive(watch.runId).catch(() => false);
    if (signal.aborted) return;
    if (!active) { this.disarm(watch.runId); return; }
    watch.pings += 1;
    const startedAt = performance.now();
    const usage = await this.ping(watch.params, signal).catch(() => undefined);
    if (signal.aborted) return;
    const event = pingEvent(watch, usage);
    this.report(event);
    // A failed ping, or one that had to write the prefix, means the cache is not being held: more pings only add cost.
    const held = event.ok && event.cacheReadTokens > event.cacheWriteTokens;
    if (held && watch.pings < this.options.maxPings) this.schedule(watch, performance.now() - startedAt);
    else this.disarm(watch.runId);
  }

  private report(event: CacheKeepAliveEvent): void {
    try { this.options.onPing?.(event); } catch { /* diagnostics never affect a run */ }
  }
}
