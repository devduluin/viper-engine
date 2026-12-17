import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { withIdleDeadline } from '../../../src/shared/async/idle-deadline.js';
import { DeadlineExceededError } from '../../../src/shared/async/errors.js';

test('a silent operation is cut at timeoutMs', async () => {
  const started = Date.now();
  await assert.rejects(
    withIdleDeadline(() => new Promise<void>(() => undefined), { timeoutMs: 60, operationName: 'silent' }),
    (error: unknown) => error instanceof DeadlineExceededError,
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 55 && elapsed < 400, `cut too late or too early: ${elapsed}ms`);
});

test('touch() keeps a live operation running past timeoutMs', async () => {
  // Total work is ~6x the silence window; only liveness saves it.
  const result = await withIdleDeadline(async (_signal, beat) => {
    for (let i = 0; i < 6; i += 1) {
      await sleep(25);
      beat();
    }
    return 'alive';
  }, { timeoutMs: 60, operationName: 'chatty' })
    .then(value => value, (error: unknown) => error);
  assert.equal(result, 'alive');
});

// Captured by the last test below so a late touch can be attempted after settle.
let touch: () => void = () => undefined;

test('hardDeadlineAt is never extended by touch()', async () => {
  const started = Date.now();
  await assert.rejects(
    withIdleDeadline(async (signal, beat) => {
      // Beat forever: liveness must not buy unlimited time. The loop stops on abort so the
      // test process can exit instead of leaving a spinning promise behind.
      while (!signal.aborted) {
        await sleep(10);
        beat();
      }
      throw signal.reason;
    }, { timeoutMs: 40, operationName: 'chatty-but-capped', hardDeadlineAt: Date.now() + 120 }),
    (error: unknown) => error instanceof DeadlineExceededError,
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 400, `hard deadline ignored: ${elapsed}ms`);
});

test('an already-aborted caller rejects with its reason and never starts the work', async () => {
  const controller = new AbortController();
  const reason = new Error('caller cancelled');
  controller.abort(reason);
  let startedWork = false;
  await assert.rejects(
    withIdleDeadline(async () => { startedWork = true; return 1; }, {
      timeoutMs: 1_000, operationName: 'pre-aborted', signal: controller.signal,
    }),
    (error: unknown) => error === reason,
  );
  assert.equal(startedWork, false);
});

test('a hard deadline that already passed cuts immediately', async () => {
  await assert.rejects(
    withIdleDeadline(() => new Promise<void>(() => undefined), {
      timeoutMs: 5_000, operationName: 'expired', hardDeadlineAt: Date.now() - 1,
    }),
    (error: unknown) => error instanceof DeadlineExceededError,
  );
});

test('a rejecting operation propagates its own error, not a deadline error', async () => {
  const boom = new Error('remote failed');
  await assert.rejects(
    withIdleDeadline(async () => { throw boom; }, { timeoutMs: 1_000, operationName: 'boom' }),
    (error: unknown) => error === boom,
  );
});

test('touch() after settle is a no-op and cannot resurrect the deadline', async () => {
  const value = await withIdleDeadline(async (_signal, beat) => {
    touch = beat;
    return 'done';
  }, { timeoutMs: 50, operationName: 'late-touch' });
  assert.equal(value, 'done');
  assert.doesNotThrow(() => touch());
  await sleep(80);
  assert.equal(value, 'done');
});
