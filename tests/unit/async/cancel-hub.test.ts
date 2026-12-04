import assert from 'node:assert/strict';
import test from 'node:test';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { scopeFromAuthenticatedIdentity } from '../../../src/contracts/identity/scope.js';
import { LeaseGuard } from '../../../src/application/durable/lease-guard.js';
import type { DurableDriverDependencies } from '../../../src/application/durable/types.js';
import { cancelHubFor } from '../../../src/shared/async/cancel-hub.js';

test('cancelHubFor isolates pools, wakes listeners, and aborts LeaseGuard immediately', async () => {
  const poolA = {};
  const poolB = {};
  const hubA = cancelHubFor(poolA);
  const hubB = cancelHubFor(poolB);
  assert.notEqual(hubA, hubB);

  let wokenA = 0;
  let wokenB = 0;
  const unsubWakeA = hubA.subscribeWake(() => { wokenA += 1; });
  const unsubWakeB = hubB.subscribeWake(() => { wokenB += 1; });

  const runId = parseId('run', 'run-instant-cancel');
  const scope = scopeFromAuthenticatedIdentity({
    actorId: parseId('actor', 'a'),
    appId: parseId('app', 'app'),
    tenantId: parseId('tenant', 't'),
  });
  const claim = {
    runId,
    conversationId: parseId('conversation', 'conv-1'),
    owner: scope,
    status: 'running' as const,
    revision: 1,
    lease: { workerId: 'w1', fence: 1 },
    expiresAt: Date.now() + 60_000,
    cancelRequested: false,
    inFlightToolCalls: [],
  };
  const deps = {
    heartbeatMs: 20_000,
    leaseMs: 60_000,
    clock: { now: () => 1_000 },
    subscribeCancel: (id: typeof runId, listener: () => void) => hubA.subscribeRun(id, listener),
  } as unknown as DurableDriverDependencies;

  const guard = new LeaseGuard(claim, scope, deps);
  guard.start();
  assert.equal(guard.cancelled, false);
  assert.equal(guard.controller.signal.aborted, false);

  hubB.emitCancel(runId);
  assert.equal(guard.cancelled, false);
  assert.equal(wokenB, 1);
  assert.equal(wokenA, 0);

  hubA.emitCancel(runId);
  assert.equal(guard.cancelled, true);
  assert.equal(guard.controller.signal.aborted, true);
  assert.equal(wokenA, 1);

  unsubWakeA();
  unsubWakeB();
  await guard.close();
});
