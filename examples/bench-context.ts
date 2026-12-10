import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { prepareContext } from '../src/agent/context/prepare.js';
import type { ContextCheckpoint } from '../src/contracts/context/checkpoint.js';
import type { Message } from '../src/contracts/messages/message.js';
import { parseMessage } from '../src/contracts/messages/parse-message.js';
import { SCRIPTED_CAPABILITIES } from '../tests/support/agent/scripted-model.js';
import { testContext } from '../tests/support/agent/setup.js';

/**
 * Deterministic offline benchmark of one long agent turn through the real prepareContext (no provider, DB or env).
 * Metrics per step: CPU ms, request size, and prefix stability. Providers cache only the unchanged leading part of a
 * request, so `uncachedShare` (bytes after the first difference from the previous request) is a proxy for cache misses.
 * `costIndex` = uncachedBytes + CACHE_READ_PRICE * cachedBytes (relative to one fully uncached byte; ASSUMPTION: cached input
 * costs ~10% of uncached, adjust CACHE_READ_PRICE for your provider). Lower is better.
 * Usage: node --import tsx examples/bench-context.ts [label] [steps] [compactAtTokens]
 */
const label = process.argv[2] ?? 'run';
const steps = Number(process.argv[3] ?? 200);
const CACHE_READ_PRICE = 0.1;
// BENCH_PROFILE=prod mirrors viper-pro resolveModelContextBudget for a 1M-window model (compactAt ~102k).
const prod = process.env.BENCH_PROFILE === 'prod';
const BUDGET = prod
  ? { windowTokens: 1_000_000, framingReserveTokens: 4096, maxInputBytes: 4_194_304, maxSummaryBytes: 6144, recentTurns: 6,
    compactAtTokens: Number(process.argv[4] ?? 102_000) }
  : { windowTokens: 200_000, framingReserveTokens: 2048, maxInputBytes: 1_048_576, maxSummaryBytes: 4096,
    recentTurns: 2, compactAtTokens: Number(process.argv[4] ?? 100_000) };

let seed = 1234567;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const line = (i: number) => `src/module${i % 37}/file${i}.ts:${(i * 7) % 400}: export function handler${i}(input: Input${i}): Result${i} { return run(input, ${i}); }`;
const blob = (bytes: number) => { const out: string[] = []; let n = 0; for (let i = 0; n < bytes; i++) { const l = line(Math.floor(rand() * 5000)); out.push(l); n += l.length + 1; } return out.join('\n'); };

const tools = Array.from({ length: 40 }, (_, i) => Object.freeze({ name: `tool_${i}`, description: `Tool number ${i} does something useful for the agent. `.repeat(3),
  inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Target path' }, query: { type: 'string' }, limit: { type: 'integer' } }, required: ['path'] } }));

const text = (s: string) => [{ type: 'text' as const, text: s }];
function exchange(step: number): Message[] {
  const calls = step % 3 === 0 ? 2 : 1;
  const ids = Array.from({ length: calls }, (_, c) => `call-${step}-${c}`);
  return [parseMessage({ id: `a-${step}`, role: 'assistant', content: [], toolCalls: ids.map((id, c) => ({ id, name: `tool_${(step + c) % 40}`, arguments: { path: `src/f${step}.ts` } })) }),
    ...ids.map((id, c) => parseMessage({ id: `t-${step}-${c}`, role: 'tool', toolCallId: id, outcome: 'success', content: text(blob(1500 + Math.floor(rand() * 10_000))) }))];
}

const common = (a: string, b: string) => { const n = Math.min(a.length, b.length); let i = 0; while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++; return i; };
function prefixBytes(prev: readonly string[], cur: readonly string[]): number {
  let total = 0;
  for (let i = 0; i < Math.min(prev.length, cur.length); i++) {
    if (prev[i] === cur[i]) { total += cur[i]!.length; continue; }
    return total + common(prev[i]!, cur[i]!);
  }
  return total;
}

let digest = createHash('sha256');
function simulate(count: number) {
  seed = 1234567;
  const base = testContext();
  const history: Message[] = [parseMessage({ id: 'user-0', role: 'user', content: text('Refactor the module and fix all failing tests.') })];
  let checkpoint: ContextCheckpoint | undefined; let prev: readonly string[] = [];
  digest = createHash('sha256');
  const rows: { step: number; ms: number; tokens: number; bytes: number; msgs: number; prefix: number }[] = [];
  const toolsBytes = JSON.stringify(tools).length;
  for (let step = 0; step < count; step++) {
    const input = { ...base, tools, history: { ...base.history, messages: [...history] } };
    const t0 = performance.now();
    const result = prepareContext(input, SCRIPTED_CAPABILITIES, 0, BUDGET, checkpoint);
    const ms = performance.now() - t0;
    checkpoint = result.checkpoint;
    const serial = [JSON.stringify(tools), ...result.request.messages.map(m => JSON.stringify(m))];
    const bytes = serial.reduce((n, s) => n + s.length, 0);
    for (const s of serial) digest.update(s);
    digest.update(JSON.stringify(result.checkpoint));
    rows.push({ step, ms, tokens: result.estimate.tokens, bytes, msgs: result.request.messages.length, prefix: prefixBytes(prev, serial) });
    prev = serial; void toolsBytes;
    history.push(...exchange(step));
  }
  return rows;
}

simulate(30); // warm-up (JIT)
const rows = simulate(steps);
const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((n, r) => n + f(r), 0);
const sorted = [...rows.map(r => r.ms)].sort((a, b) => a - b); const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
const totalBytes = sum(r => r.bytes); const uncached = sum(r => r.bytes - r.prefix);
const compactions = rows.filter((r, i) => i > 0 && r.prefix < rows[i - 1]!.bytes * 0.8).length;
// Behaviour fingerprint: any optimisation must keep this identical (same requests + checkpoints on every step).
const summary = { label, steps, outputDigest: digest.digest('hex').slice(0, 16), cpuMsTotal: +sum(r => r.ms).toFixed(1), cpuMsP50: +pct(0.5).toFixed(2), cpuMsP95: +pct(0.95).toFixed(2), cpuMsMax: +sorted.at(-1)!.toFixed(2),
  maxTokensEst: Math.max(...rows.map(r => r.tokens)), avgTokensEst: Math.round(sum(r => r.tokens) / rows.length),
  sentMB: +(totalBytes / 1e6).toFixed(1), uncachedShare: +(uncached / totalBytes).toFixed(4), prefixBreaks: compactions,
  costIndexMB: +((uncached + CACHE_READ_PRICE * (totalBytes - uncached)) / 1e6).toFixed(2) };
mkdirSync('artifacts/bench', { recursive: true });
writeFileSync(`artifacts/bench/context-${label}.json`, `${JSON.stringify({ summary, rows }, null, 1)}\n`);
console.log(JSON.stringify(summary));
