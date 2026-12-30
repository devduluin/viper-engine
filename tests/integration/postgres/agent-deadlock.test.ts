import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase } from './database.js';
import type { IsolatedDatabase } from './database.js';
import { PostgresRunStore } from '../../../src/adapters/persistence/postgres/run-store.js';
import { PostgresRunJournal } from '../../../src/adapters/persistence/postgres/run-journal.js';
import { transactionPool } from '../../../src/adapters/persistence/postgres/journal-commands.js';
import { withTransaction } from '../../../src/adapters/persistence/postgres/sql-client.js';
import type { SqlPool } from '../../../src/adapters/persistence/postgres/sql-client.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { testScope } from '../../support/agent/setup.js';
import { AT, event, overlappingPool } from './fixtures.js';

const OWNER = testScope('actor-1', 'app-1', 'tenant-1');
const databases: IsolatedDatabase[] = [];
after(async () => { await Promise.all(databases.map(database => database.drop())); });

const conv = (pool: SqlPool, id: string) => pool.query(
  `INSERT INTO viper_engine.conversations (id, actor_id, app_id, tenant_key) VALUES ($1, $2, $3, $4)`,
  [id, 'actor-1', 'app-1', 'tenant-1']);
const run = (pool: SqlPool, id: string, status: string, lineage: readonly unknown[] = [null, null, 0, null, null]) => pool.query(
  `INSERT INTO viper_engine.runs (id, actor_id, app_id, tenant_key, conversation_id, status,
   parent_run_id, root_run_id, depth, agent_profile, spawn_key) VALUES ($1, $2, $3, $4, 'conv-1', $5, $6, $7, $8, $9, $10)`,
  [id, 'actor-1', 'app-1', 'tenant-1', status, ...lineage]);
const link = (pool: SqlPool, id: string, from: string, to: string) => pool.query(
  `INSERT INTO viper_engine.run_links (id, from_run_id, to_run_id, actor_id, app_id, tenant_key, kind, created_at)
   VALUES ($1, $2, $3, $4, $5, $6, 'awaits', now())`, [id, from, to, 'actor-1', 'app-1', 'tenant-1']);
const rowOf = async (pool: SqlPool, id: string) => (await pool.query(
  `SELECT status, revision::int AS revision, lease_owner, lease_fence::int AS lease_fence,
   cancel_requested_at IS NOT NULL AS cancel FROM viper_engine.runs WHERE id = $1`, [id])).rows[0] as
  { status: string; revision: number; lease_owner: string | null; lease_fence: number; cancel: boolean };

function reasonOf(result: PromiseSettledResult<unknown>): string {
  if (result.status === 'fulfilled') return 'ok';
  const reason = result.reason as { code?: string; message?: string } | undefined;
  return String(reason?.code ?? reason?.message ?? reason);
}
const isDeadlock = (result: PromiseSettledResult<unknown>) => /40P01|deadlock/i.test(reasonOf(result));

/**
 * P0-D2 regression guard. Every terminal status write in production goes through PostgresRunStore, which locks the
 * ancestor chain root -> leaf (lockAncestorsTopDown) and the settle_agent_runs trigger uses the same order. Racing
 * child settlements, a parent cancellation and a grandchild settlement on one tree must therefore never AB-BA
 * deadlock (SQLSTATE 40P01). overlappingPool pauses after each run-row lock so the writers genuinely overlap.
 */
test('P0-D2: concurrent store settlements and cancellation on a run tree never deadlock (40P01)', async () => {
  const database = await createDatabase();
  databases.push(database);
  const pool = database.pool;
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'running');
  await run(pool, 'c1', 'running', ['parent', 'parent', 1, 'explorer', 'k1']);
  await run(pool, 'c2', 'running', ['parent', 'parent', 1, 'tester', 'k2']);
  await run(pool, 'leaf', 'running', ['c1', 'parent', 2, 'explorer', 'k3']);
  await link(pool, 'a1', 'parent', 'c1');
  await link(pool, 'a2', 'parent', 'c2');
  await link(pool, 'a3', 'c1', 'leaf');
  const store = new PostgresRunStore(overlappingPool(pool, 200));
  const parent = await rowOf(pool, 'parent');
  const c1 = await rowOf(pool, 'c1');
  const c2 = await rowOf(pool, 'c2');
  const leaf = await rowOf(pool, 'leaf');
  const results = await Promise.allSettled([
    store.transition(OWNER, parseId('run', 'c1'), { to: 'completed', expectedRevision: c1.revision, at: AT, events: [event('run.completed')] }),
    store.transition(OWNER, parseId('run', 'c2'), { to: 'completed', expectedRevision: c2.revision, at: AT, events: [event('run.completed')] }),
    store.transition(OWNER, parseId('run', 'leaf'), { to: 'completed', expectedRevision: leaf.revision, at: AT, events: [event('run.completed')] }),
    store.transition(OWNER, parseId('run', 'parent'), { to: 'cancelled', expectedRevision: parent.revision, at: AT, events: [event('run.cancelled')] }),
  ]);
  const deadlocked = results.filter(isDeadlock);
  assert.equal(deadlocked.length, 0, `AB-BA deadlock: ${results.map(reasonOf).join(', ')}`);
  assert.equal((await rowOf(pool, 'parent')).status, 'cancelled');
});

test('P0-D2: a parent cancellation racing a child settlement serializes top-down without deadlock', async () => {
  const database = await createDatabase();
  databases.push(database);
  const pool = database.pool;
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'running');
  await run(pool, 'c1', 'running', ['parent', 'parent', 1, 'explorer', 'k1']);
  await link(pool, 'a1', 'parent', 'c1');
  const racing = new PostgresRunStore(overlappingPool(pool, 400));
  const plain = new PostgresRunStore(pool);
  const cancel = racing.transition(OWNER, parseId('run', 'parent'),
    { to: 'cancelled', expectedRevision: (await rowOf(pool, 'parent')).revision, at: AT, events: [event('run.cancelled')] });
  await delay(120);
  const settle = plain.transition(OWNER, parseId('run', 'c1'),
    { to: 'completed', expectedRevision: (await rowOf(pool, 'c1')).revision, at: AT, events: [event('run.completed')] });
  const results = await Promise.allSettled([settle, cancel]);
  assert.equal(results.filter(isDeadlock).length, 0, `AB-BA deadlock: ${results.map(reasonOf).join(', ')}`);
  assert.equal((await rowOf(pool, 'parent')).status, 'cancelled');
});

test('P0-D2: two siblings settling concurrently wake the parked parent exactly once', async () => {
  const database = await createDatabase();
  databases.push(database);
  const pool = database.pool;
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'waiting_for_agents');
  await pool.query(`UPDATE viper_engine.runs SET lease_owner = 'w', lease_expires_at = now() WHERE id = 'parent'`);
  await run(pool, 'c1', 'running', ['parent', 'parent', 1, 'explorer', 'k1']);
  await run(pool, 'c2', 'running', ['parent', 'parent', 1, 'tester', 'k2']);
  await link(pool, 'a1', 'parent', 'c1');
  await link(pool, 'a2', 'parent', 'c2');
  const before = await rowOf(pool, 'parent');
  const store = new PostgresRunStore(overlappingPool(pool, 150));
  const c1 = await rowOf(pool, 'c1');
  const c2 = await rowOf(pool, 'c2');
  const results = await Promise.allSettled([
    store.transition(OWNER, parseId('run', 'c1'), { to: 'completed', expectedRevision: c1.revision, at: AT, events: [event('run.completed')] }),
    store.transition(OWNER, parseId('run', 'c2'), { to: 'failed', expectedRevision: c2.revision, at: AT, events: [event('run.failed')] }),
  ]);
  assert.equal(results.filter(isDeadlock).length, 0, `AB-BA deadlock: ${results.map(reasonOf).join(', ')}`);
  const woken = await rowOf(pool, 'parent');
  assert.deepEqual([woken.status, woken.revision, woken.lease_owner, woken.lease_fence],
    ['running', before.revision + 1, null, before.lease_fence + 1]);
  const open = await pool.query(`SELECT count(*)::int AS n FROM viper_engine.run_links
    WHERE from_run_id = 'parent' AND kind = 'awaits' AND satisfied_at IS NULL`);
  assert.equal(open.rows[0]!.n, 0);
});

test('the journal waits for the parent before locking a child that is being cancelled', { timeout: 12_000 }, async () => {
  const database = await createDatabase();
  databases.push(database);
  const pool = database.pool;
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'running');
  await run(pool, 'c1', 'running', ['parent', 'parent', 1, 'explorer', 'k1']);
  await pool.query(`UPDATE viper_engine.runs SET lease_owner = 'worker', lease_fence = 1,
    lease_expires_at = now() + interval '30 seconds' WHERE id = 'c1'`);
  const child = parseId('run', 'c1');
  const before = await rowOf(pool, child);
  let reachedAncestors!: () => void;
  const ancestorQuery = new Promise<void>(resolve => { reachedAncestors = resolve; });
  const journal = new PostgresRunJournal({ ...transactionPool(pool), transaction: work => withTransaction(pool, tx => work({
    query: (sql, values) => {
      if (sql.includes('WITH RECURSIVE anc')) reachedAncestors();
      return tx.query(sql, values);
    },
  })) });
  const settling = withTransaction(pool, async tx => {
    await tx.query(`SELECT id FROM viper_engine.runs WHERE id = 'parent' FOR UPDATE`);
    const commit = journal.commit(OWNER, child, { lease: { workerId: 'worker', fence: 1 }, at: Date.now(), expectedRevision: 0, state: {},
      commands: [{ kind: 'run_transition', input: { to: 'completed', expectedRevision: before.revision, at: Date.now(), events: [] } }] });
    const result = Promise.allSettled([commit]);
    await Promise.race([ancestorQuery, commit]);
    const cancelled = await new PostgresRunStore(transactionPool(tx)).requestCancellation(OWNER, child, Date.now(), []);
    assert.equal(cancelled.ok, true);
    return { result };
  });
  const { result } = await settling;
  const [commit] = await result;
  assert.equal(commit?.status, 'fulfilled', commit && reasonOf(commit));
  if (commit?.status === 'fulfilled' && !commit.value.ok) assert.equal(commit.value.error.code, 'revision_conflict');
  else assert.fail('the child revision should advance after cancellation');
  assert.equal((await rowOf(pool, child)).cancel, true);
});
