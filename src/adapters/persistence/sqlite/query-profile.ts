import { performance } from 'node:perf_hooks';

/**
 * Opt-in diagnostic (VIPER_SQL_PROFILE=1) for event-loop stalls caused by synchronous SQLite work. `node:sqlite` blocks the
 * thread, and `await` between queries only moves through microtasks, so a transaction can hold the loop for many statements
 * plus the JS decoding between them. A "stretch" is a run of statements with no macrotask boundary between them: its wall
 * time (first statement start to the next setImmediate) includes that JS, its db time only the statements themselves.
 * Records SQL text with whitespace collapsed (never parameter values) and writes one summary line per window.
 */
const WINDOW_MS = 10_000;
const MIN_STRETCH_MS = 50;
const KEY_CHARS = 90;
const TOP_STATEMENTS = 12;
const TOP_STRETCHES = 5;
const TOP_CALLERS = 3;
const CALLER_FRAMES = 8;
const STACK_DEPTH = 40;

interface Stat { count: number; totalMs: number; maxMs: number; rows: number; callers: Map<string, number> }
interface Stretch { wallMs: number; dbMs: number; statements: number; keys: Map<string, number> }
export interface QueryProfileSummary {
  readonly event: 'viper_sql_profile';
  readonly windowMs: number;
  readonly statements: number;
  readonly dbMs: number;
  readonly top: readonly { sql: string; count: number; totalMs: number; maxMs: number; rows: number; callers: readonly string[] }[];
  readonly stretches: readonly { wallMs: number; dbMs: number; statements: number; sql: readonly string[] }[];
}

const round = (value: number): number => Math.round(value * 10) / 10;

/** Error stack captured at the statement (async frames included), or undefined when it cannot be taken. */
export function captureStack(): string | undefined {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = STACK_DEPTH;
  try { return new Error().stack; } finally { Error.stackTraceLimit = limit; }
}

/** The first frames outside the sqlite pool and node internals, as `fn@file:line`, closest caller first. */
export function callerOf(stack: string): string {
  const frames: string[] = [];
  for (const line of stack.split('\n').slice(1)) {
    const match = /^\s*at (?:async )?(?:(.+?) \()?(?:file:\/\/\/)?(.*?):(\d+):\d+\)?$/.exec(line);
    if (match === null) continue;
    const file = match[2] ?? '';
    if (/^node:|sqlite[\\/](?:pool|query-profile)\.[jt]s$/.test(file)) continue;
    frames.push(`${match[1] ?? '(anon)'}@${file.split(/[\\/]/).slice(-2).join('/')}:${match[3]}`);
    if (frames.length === CALLER_FRAMES) break;
  }
  return frames.length === 0 ? '(no frames)' : frames.join(' < ');
}

export class QueryProfile {
  private stats = new Map<string, Stat>();
  private stretches: Stretch[] = [];
  private open: (Stretch & { startedAt: number }) | undefined;
  private windowStart = performance.now();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly sink: (summary: QueryProfileSummary) => void) {}

  /** Starts periodic reporting; the timer never keeps the process alive. */
  start(): this {
    this.timer ??= setInterval(() => this.report(), WINDOW_MS);
    this.timer.unref();
    return this;
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** `startedAt` is performance.now() before the statement ran; `stack` (optional) is an Error stack taken at the call site. */
  record(text: string, startedAt: number, rows: number, stack?: string): void {
    const end = performance.now();
    const ms = end - startedAt;
    const key = text.replace(/\s+/g, ' ').trim().slice(0, KEY_CHARS);
    const stat = this.stats.get(key) ?? { count: 0, totalMs: 0, maxMs: 0, rows: 0, callers: new Map<string, number>() };
    stat.count += 1; stat.totalMs += ms; stat.rows += rows;
    if (stack !== undefined) { const caller = callerOf(stack); stat.callers.set(caller, (stat.callers.get(caller) ?? 0) + 1); }
    if (ms > stat.maxMs) stat.maxMs = ms;
    this.stats.set(key, stat);
    if (this.open === undefined) {
      this.open = { wallMs: 0, dbMs: 0, statements: 0, keys: new Map(), startedAt };
      setImmediate(() => this.close());
    }
    this.open.dbMs += ms;
    this.open.statements += 1;
    this.open.keys.set(key, (this.open.keys.get(key) ?? 0) + 1);
  }

  report(): void {
    const now = performance.now();
    if (this.stats.size === 0) { this.windowStart = now; return; }
    const entries = [...this.stats.entries()].sort((a, b) => b[1].totalMs - a[1].totalMs);
    const top = entries.slice(0, TOP_STATEMENTS).map(([sql, s]) => ({
      sql, count: s.count, totalMs: round(s.totalMs), maxMs: round(s.maxMs), rows: s.rows,
      callers: [...s.callers.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP_CALLERS).map(([caller, count]) => `${count}x ${caller}`),
    }));
    const stretches = this.stretches.sort((a, b) => b.wallMs - a.wallMs).slice(0, TOP_STRETCHES).map(item => ({
      wallMs: round(item.wallMs), dbMs: round(item.dbMs), statements: item.statements,
      sql: [...item.keys.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([sql, count]) => `${count}x ${sql}`),
    }));
    this.sink({
      event: 'viper_sql_profile', windowMs: Math.round(now - this.windowStart),
      statements: entries.reduce((sum, [, s]) => sum + s.count, 0),
      dbMs: round(entries.reduce((sum, [, s]) => sum + s.totalMs, 0)), top, stretches,
    });
    this.stats = new Map(); this.stretches = []; this.windowStart = now;
  }

  private close(): void {
    const open = this.open;
    this.open = undefined;
    if (open === undefined) return;
    open.wallMs = performance.now() - open.startedAt;
    if (open.wallMs >= MIN_STRETCH_MS) this.stretches.push(open);
  }
}

/** Undefined unless VIPER_SQL_PROFILE is 1/true, so the default path costs a single property check. */
export function createQueryProfile(env: Readonly<Record<string, string | undefined>>): QueryProfile | undefined {
  const flag = env['VIPER_SQL_PROFILE']?.trim().toLowerCase();
  if (flag !== '1' && flag !== 'true') return undefined;
  return new QueryProfile(summary => { process.stderr.write(`${JSON.stringify(summary)}\n`); }).start();
}
