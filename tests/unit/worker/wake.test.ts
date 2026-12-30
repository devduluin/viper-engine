import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkerHost } from '../../../src/application/worker/host.js';
import { workerFailureCode } from '../../../src/bootstrap/worker/failures.js';
import { cancelHubFor } from '../../../src/shared/async/cancel-hub.js';
import { withDeadline } from '../../../src/shared/async/deadline.js';

test('a wake during a delivery is not lost, and one during the pause ends it', async () => {
  const hub = cancelHubFor({}); let calls = 0; const reached = new Map<number, () => void>();
  const call = (n: number) => new Promise<void>(resolve => { reached.set(n, resolve); });
  const second = call(2); const third = call(3);
  const worker = createWorkerHost({ clock: { now: () => Date.now() }, classify: workerFailureCode, maintain: async () => 0,
    subscribeWake: listener => hub.subscribeWake(listener),
    engine: { close: async () => undefined, runOnce: async () => {
      calls += 1; reached.get(calls)?.();
      if (calls === 1) { hub.emitWake(); return { kind: 'yielded', runId: 'run' }; }
      return { kind: 'idle' };
    } } }, { workerId: 'wake-test', concurrency: 1, pollMs: 60_000, maintenanceMs: 60_000, shutdownTimeoutMs: 1000 });
  worker.start();
  try {
    await withDeadline(() => second, { operationName: 'wake during delivery', timeoutMs: 2000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(calls, 2, 'an idle poll must not spin');
    hub.emitWake();
    await withDeadline(() => third, { operationName: 'wake during pause', timeoutMs: 2000 });
  } finally { await worker.stop(); }
});
