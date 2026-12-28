import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { DEFAULT_SLICE_MS, sliceMsFromEnv, TimeSlicer } from '../../../src/adapters/persistence/sqlite/time-slice.js';

const spin = (ms: number): void => { const end = performance.now() + ms; while (performance.now() < end) { /* block */ } };

async function chain(slicer: TimeSlicer, statements: number, msEach: number): Promise<void> {
  for (let index = 0; index < statements; index += 1) { await slicer.yieldIfSliceExceeded(); spin(msEach); }
}

test('a long chain of statements lets a pending macrotask run before it finishes', async () => {
  const slicer = new TimeSlicer(10);
  let ran = false;
  setImmediate(() => { ran = true; });
  let ranBeforeEnd = false;
  await chain(slicer, 12, 5);
  ranBeforeEnd = ran;
  assert.equal(ranBeforeEnd, true);
});

test('time slicing bounds the longest uninterrupted run to roughly one slice plus one statement', async () => {
  // A busy machine can pause one attempt; broken slicing blocks for about 200 ms in every attempt.
  let best = Infinity;
  for (let attempt = 0; attempt < 3 && best >= 60; attempt += 1) {
    const slicer = new TimeSlicer(10);
    let longest = 0; let last = performance.now();
    const tick = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
    try { await chain(slicer, 40, 5); await new Promise<void>(resolve => setTimeout(resolve, 5)); } finally { clearInterval(tick); }
    best = Math.min(best, longest);
  }
  assert.ok(best < 60, `longest uninterrupted run was ${best.toFixed(1)} ms`);
});

test('a disabled slicer never yields, so the chain stays a single macrotask', async () => {
  const slicer = new TimeSlicer(0);
  let ran = false;
  setImmediate(() => { ran = true; });
  await chain(slicer, 12, 5);
  assert.equal(ran, false);
  await new Promise<void>(resolve => setImmediate(resolve));
});

test('short work between macrotasks does not yield', async () => {
  const slicer = new TimeSlicer(50);
  let ran = false;
  setImmediate(() => { ran = true; });
  await chain(slicer, 4, 1);
  assert.equal(ran, false);
  await new Promise<void>(resolve => setImmediate(resolve));
});

test('VIPER_SQLITE_SLICE_MS: default, explicit, zero and invalid values', () => {
  assert.equal(sliceMsFromEnv({}), DEFAULT_SLICE_MS);
  assert.equal(sliceMsFromEnv({ VIPER_SQLITE_SLICE_MS: '25' }), 25);
  assert.equal(sliceMsFromEnv({ VIPER_SQLITE_SLICE_MS: '0' }), 0);
  assert.equal(sliceMsFromEnv({ VIPER_SQLITE_SLICE_MS: '-3' }), DEFAULT_SLICE_MS);
  assert.equal(sliceMsFromEnv({ VIPER_SQLITE_SLICE_MS: 'abc' }), DEFAULT_SLICE_MS);
});
