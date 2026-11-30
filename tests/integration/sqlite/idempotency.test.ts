import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDEMPOTENCY_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/idempotency-schema.js';
import { SqliteIdempotencyStore } from '../../../src/adapters/persistence/sqlite/idempotency-store.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { AT, digest, owner } from '../postgres/fixtures.js';

test('expired requests get a new claim; stale requests cannot commit or delete the new claim', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    await pool.migrate(IDEMPOTENCY_SPIKE_SCHEMA);
    const store = new SqliteIdempotencyStore(pool);
    const key = { operation: 'create.run', key: 'example', fingerprint: digest };
    const starts = await Promise.all([1, 2].map(() => store.begin(owner, { ...key, at: AT, ttlMs: 1000 })));
    const original = starts.flatMap(row => row.ok && row.value.status === 'started' ? [row.value.claimId] : []);
    assert.equal(original.length, 1);
    const next = await store.begin(owner, { ...key, at: AT + 1000, ttlMs: 1000 });
    assert.ok(next.ok && next.value.status === 'started');
    const claimId = next.value.claimId;
    assert.notEqual(claimId, original[0]);
    const old = { ...key, claimId: original[0]! };
    assert.deepEqual(await store.abandon(owner, old), { ok: true, value: { abandoned: false } });
    assert.equal((await store.complete(owner, { ...old, resourceRef: 'old' })).ok, false);
    assert.ok((await store.complete(owner, { ...key, claimId, resourceRef: 'saved' })).ok);
    assert.deepEqual(await store.begin(owner, { ...key, at: AT + 1000, ttlMs: 1000 }),
      { ok: true, value: { status: 'replay', resourceRef: 'saved' } });
  } finally { await pool.end(); }
});
