import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { SqliteRunLeaseStore } from '../../../src/adapters/persistence/sqlite/lease-store.js';
import { SqliteRunEventReader } from '../../../src/adapters/persistence/sqlite/run-event-reader.js';
import { RUN_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/run-schema.js';
import { SqliteConversationStore, SqliteRunStore } from '../../../src/adapters/persistence/sqlite/run-store.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { AT, event, other, owner, tenanted } from '../postgres/fixtures.js';

const conv = parseId('conversation', 'conv-sqlite');
const run = parseId('run', 'run-sqlite');

async function seed(pool: SqlitePool) {
  await pool.migrate(RUN_SPIKE_SCHEMA);
  const conversations = new SqliteConversationStore(pool);
  const runs = new SqliteRunStore(pool, () => AT);
  const conversation = await conversations.create(owner, { id: conv, at: AT, title: 'Stock' });
  assert.deepEqual(await conversations.get(owner, conv), conversation);
  const queued = event('run.queued');
  assert.ok((await runs.create(owner, { id: run, conversationId: conv, at: AT, events: [queued] })).ok);
  return { conversations, runs, queued };
}

test('run store scopes reads, serializes compare-and-set, rolls back duplicate events, and persists after reopen', async () => {
  const temp = await mkdtemp(path.join(process.cwd(), 'sqlite-run-'));
  const engine = path.join(temp, 'engine.db');
  const pool = new SqlitePool({ engine });
  try {
    const { conversations, runs, queued } = await seed(pool);
    for (const scope of [other, tenanted]) {
      assert.equal((await conversations.get(scope, conv)).ok, false);
      assert.equal((await runs.get(scope, run)).ok, false);
    }
    const start = { to: 'running', expectedRevision: 1, at: AT } as const;
    await assert.rejects(runs.transition(owner, run, { ...start, events: [queued] }), /UNIQUE constraint failed/);
    const pending = await runs.get(owner, run);
    assert.ok(pending.ok && pending.value.revision === 1);
    const writes = await Promise.all([1, 2].map(() => runs.transition(owner, run, { ...start, events: [event('run.started')] })));
    assert.equal(writes.filter(result => result.ok).length, 1);
    assert.ok(writes.some(result => !result.ok && result.error.code === 'revision_conflict'));
    await pool.end();
    const reopened = new SqlitePool({ engine });
    try {
      const result = await new SqliteRunStore(reopened).get(owner, run);
      assert.ok(result.ok && result.value.status === 'running' && result.value.revision === 2);
      const reader = new SqliteRunEventReader(reopened);
      const events = await reader.readAfter(owner, run, 0, 10);
      assert.ok(events.ok);
      assert.deepEqual(events.value.map(({ sequence, type, payload }) => ({ sequence, type, payload: { ...payload } })), [
        { sequence: 1, type: 'run.queued', payload: { revision: 1 } },
        { sequence: 2, type: 'run.started', payload: { revision: 2 } },
      ]);
      const after = await reader.readAfter(owner, run, 1, 1);
      assert.ok(after.ok && after.value.length === 1 && after.value[0]?.sequence === 2);
      assert.ok(!(await reader.readAfter(other, run, 0, 10)).ok);
      await assert.rejects(reader.readAfter(owner, run, -1, 10), RangeError);
    } finally { await reopened.end(); }
  } finally {
    await pool.end();
    await rm(temp, { recursive: true, force: true });
  }
});

test('wake fences the previous holder and lease expiry uses clock time inside the transaction', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    await seed(pool);
    let now = AT;
    const runs = new SqliteRunStore(pool, () => now);
    const leases = new SqliteRunLeaseStore(pool, () => now);
    const candidates = await Promise.all(['worker-a', 'worker-b'].map(worker => leases.claimNext(worker, AT, 1000)));
    assert.equal(candidates.filter(Boolean).length, 1);
    const first = candidates.find(Boolean);
    assert.ok(first);
    assert.deepEqual(await leases.renew(run, first.lease, AT, 2000), { ok: true, value: { expiresAt: AT + 2000 } });
    now = AT + 2000;
    const expired = await runs.transition(owner, run, { to: 'running', at: AT, expectedRevision: 1, events: [], lease: first.lease });
    assert.ok(!expired.ok && expired.error.code === 'lease_lost');
    const second = await leases.claimNext('worker-c', AT, 1000);
    assert.ok(second && second.lease.fence > first.lease.fence);
    assert.ok((await runs.transition(owner, run, { to: 'running', at: now, expectedRevision: 1, events: [], lease: second.lease })).ok);
    assert.ok((await runs.transition(owner, run, { to: 'waiting_for_approval', at: now, expectedRevision: 2, events: [], lease: second.lease })).ok);
    const resumed = await runs.wake(owner, run, { at: now, expectedRevision: 3, events: [] });
    assert.ok(resumed.ok && resumed.value.status === 'running');
    const stale = await runs.transition(owner, run, { to: 'completed', at: now, expectedRevision: 4, events: [], lease: second.lease });
    assert.ok(!stale.ok && stale.error.code === 'lease_lost');
  } finally { await pool.end(); }
});
