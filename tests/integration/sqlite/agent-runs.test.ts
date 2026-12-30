import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { SqliteRunLeaseStore } from '../../../src/adapters/persistence/sqlite/lease-store.js';
import { SqliteConversationStore, SqliteRunStore } from '../../../src/adapters/persistence/sqlite/run-store.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { testScope } from '../../support/agent/setup.js';
import { SQLITE_MIGRATIONS, migrateSqlitePrototype, sqliteSchemaStatus } from '../../../src/adapters/persistence/sqlite/migrate.js';

const OWNER = ['actor-1', 'app-1', 'tenant-1'];
const conv = (pool: SqlitePool, id: string, extra = '', values: unknown[] = []) => pool.query(
  `INSERT INTO viper_engine.conversations (id, actor_id, app_id, tenant_key, created_at_ms, updated_at_ms${extra ? ', ' + extra : ''})
   VALUES (?, ?, ?, ?, 1, 1${values.map(() => ', ?').join('')})`, [id, ...OWNER, ...values]);
const run = (pool: SqlitePool, id: string, status: string, lineage: readonly unknown[] = []) => pool.query(
  `INSERT INTO viper_engine.runs (id, actor_id, app_id, tenant_key, conversation_id, status, created_at_ms, updated_at_ms
   ${lineage.length ? ', parent_run_id, root_run_id, depth, agent_profile, spawn_key' : ''})
   VALUES (?, ?, ?, ?, 'conv-1', ?, 1, 1${lineage.map(() => ', ?').join('')})`, [id, ...OWNER, status, ...lineage]);

/** A running child of `parent` and an open awaits link to it, so the parent can stay parked. */
async function awaitChild(pool: SqlitePool, parent: string, conversation: string, key: string) {
  await pool.query(`INSERT INTO viper_engine.runs (id, actor_id, app_id, tenant_key, conversation_id, status, created_at_ms, updated_at_ms,
    parent_run_id, root_run_id, depth, agent_profile, spawn_key, lease_owner, lease_expires_at_ms)
    SELECT ?, actor_id, app_id, tenant_key, ?, 'running', 1, 1, id, id, 1, 'explorer', ?, 'busy-worker', 9e15
    FROM viper_engine.runs WHERE id = ?`, [`${parent}-child`, conversation, key, parent]);
  await pool.query(`INSERT INTO viper_engine.run_links (id, from_run_id, to_run_id, actor_id, app_id, tenant_key, kind, created_at_ms)
    SELECT ?, id, ?, actor_id, app_id, tenant_key, 'awaits', 1 FROM viper_engine.runs WHERE id = ?`, [`${parent}-awaits`, `${parent}-child`, parent]);
}

async function withDatabase(body: (pool: SqlitePool) => Promise<void>) {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-agents-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try { await body(pool); } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
}

test('upgrading SQLite from v3 rebuilds runs without losing rows, events or foreign keys', () => withDatabase(async pool => {
  await pool.migrateSeries(SQLITE_MIGRATIONS.slice(0, 3));
  await conv(pool, 'conv-1');
  await run(pool, 'run-old', 'completed');
  await pool.query(`INSERT INTO viper_engine.run_events (run_id, sequence, event_id, actor_id, app_id, tenant_key, conversation_id,
    type, occurred_at_ms, payload) VALUES ('run-old', 1, 'evt-1', ?, ?, ?, 'conv-1', 'run.queued', 1, '{}')`, OWNER);
  assert.deepEqual(await migrateSqlitePrototype(pool), { applied: [4, 5, 6, 7], current: 7 });
  assert.equal((await sqliteSchemaStatus(pool)).ready, true);
  const old = (await pool.query(`SELECT status, depth, parent_run_id FROM viper_engine.runs WHERE id = 'run-old'`)).rows[0];
  assert.deepEqual({ ...old as object }, { status: 'completed', depth: 0, parent_run_id: null });
  assert.deepEqual({ ...(await pool.query(`SELECT count(*) AS n FROM viper_engine.run_events`)).rows[0] as object }, { n: 1 });
  // Foreign keys are back on: an event for a missing run and deleting a referenced run both fail.
  await assert.rejects(pool.query(`INSERT INTO viper_engine.run_events (run_id, sequence, event_id, actor_id, app_id, tenant_key,
    conversation_id, type, occurred_at_ms, payload) VALUES ('nope', 1, 'evt-2', ?, ?, ?, 'conv-1', 'run.queued', 1, '{}')`, OWNER));
  await assert.rejects(pool.query(`DELETE FROM viper_engine.runs WHERE id = 'run-old'`));
  // The table-level triggers survived the rebuild.
  await assert.rejects(pool.query(`UPDATE viper_engine.runs SET revision = 5 WHERE id = 'run-old'`), /revision/);
}));

test('SQLite agent schema: lineage shape, spawn idempotency, waiting_for_agents and links', () => withDatabase(async pool => {
  await migrateSqlitePrototype(pool);
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'waiting_for_agents');
  await run(pool, 'child', 'queued', ['parent', 'parent', 1, 'explorer', 'k1']);
  await assert.rejects(run(pool, 'child-dup', 'queued', ['parent', 'parent', 1, 'explorer', 'k1']), /UNIQUE/);
  await assert.rejects(run(pool, 'half', 'queued', ['parent', null, 1, 'explorer', 'k2']), /CHECK/);
  await assert.rejects(run(pool, 'orphan', 'queued', ['missing', 'missing', 1, 'explorer', 'k3']), /FOREIGN KEY/);
  await assert.rejects(run(pool, 'bad-profile', 'queued', ['parent', 'parent', 1, 'Bad Name', 'k4']), /CHECK/);
  await assert.rejects(pool.query(`UPDATE viper_engine.runs SET agent_profile = 'tester' WHERE id = 'child'`), /lineage/);

  const link = (id: string, kind: string, from = 'parent', to = 'child') => pool.query(`INSERT INTO viper_engine.run_links
    (id, from_run_id, to_run_id, actor_id, app_id, tenant_key, kind, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`, [id, from, to, ...OWNER, kind]);
  await link('l1', 'spawned');
  await link('l2', 'awaits');
  await assert.rejects(link('l3', 'spawned'), /UNIQUE/);
  await assert.rejects(link('l4', 'messaged', 'parent', 'parent'), /CHECK/);
  await assert.rejects(pool.query(`UPDATE viper_engine.run_links SET satisfied_at_ms = 5 WHERE id = 'l1'`), /CHECK/);
  await pool.query(`UPDATE viper_engine.run_links SET satisfied_at_ms = 5 WHERE id = 'l2'`);
  await assert.rejects(pool.query(`UPDATE viper_engine.run_links SET satisfied_at_ms = 6 WHERE id = 'l2'`), /satisfied once/);
  await assert.rejects(pool.query(`DELETE FROM viper_engine.run_links WHERE id = 'l1'`), /immutable/);
}));

test('SQLite agent conversations need a parent of the same owner and keep their kind', () => withDatabase(async pool => {
  await migrateSqlitePrototype(pool);
  await conv(pool, 'conv-1');
  await conv(pool, 'conv-child', 'kind, parent_conversation_id', ['agent', 'conv-1']);
  await assert.rejects(conv(pool, 'conv-x', 'kind', ['agent']), /parent/);
  await assert.rejects(conv(pool, 'conv-y', 'parent_conversation_id', ['conv-1']), /parent/);
  await assert.rejects(pool.query(`INSERT INTO viper_engine.conversations (id, actor_id, app_id, tenant_key, created_at_ms, updated_at_ms,
    kind, parent_conversation_id) VALUES ('conv-z', 'other', 'app-1', 'tenant-1', 1, 1, 'agent', 'conv-1')`), /parent/);
  await assert.rejects(pool.query(`UPDATE viper_engine.conversations SET kind = 'chat', parent_conversation_id = NULL WHERE id = 'conv-child'`), /immutable/);
  const listed = await pool.query(`SELECT kind FROM viper_engine.conversations WHERE id = 'conv-1'`);
  assert.equal((listed.rows[0] as { kind: string }).kind, 'chat');
}));

test('a parked waiting_for_agents run holds no lease, is not claimed, but is claimable to cancel and wakeable', () => withDatabase(async pool => {
  await migrateSqlitePrototype(pool);
  const scope = testScope();
  const at = 1_800_000_000_000;
  const conversations = new SqliteConversationStore(pool);
  const runs = new SqliteRunStore(pool, () => at);
  const leases = new SqliteRunLeaseStore(pool, () => at);
  const conversationId = parseId('conversation', 'conv-park');
  const runId = parseId('run', 'run-park');
  await conversations.create(scope, { id: conversationId, at });
  assert.ok((await runs.create(scope, { id: runId, conversationId, at, events: [] })).ok);
  await awaitChild(pool, runId, conversationId, 'park');
  await pool.query(`UPDATE viper_engine.runs SET status = 'waiting_for_agents' WHERE id = ?`, [runId]);

  assert.equal(await leases.claimNext('worker-1', at, 30_000), undefined, 'a parked parent must not occupy a worker slot');
  const before = await runs.get(scope, runId);
  assert.ok(before.ok);
  const woken = await runs.wake(scope, runId, { expectedRevision: before.value.revision, at, events: [] });
  assert.ok(woken.ok);
  assert.equal(woken.value.status, 'running');
  assert.equal((await leases.claimNext('worker-1', at, 30_000))?.runId, runId, 'a woken run is picked up again');

  const parked = parseId('run', 'run-park-cancel');
  await runs.create(scope, { id: parked, conversationId, at, events: [] });
  await awaitChild(pool, parked, conversationId, 'park2');
  await pool.query(`UPDATE viper_engine.runs SET status = 'waiting_for_agents' WHERE id = ?`, [parked]);
  assert.ok((await runs.requestCancellation(scope, parked, at, [])).ok);
  assert.equal((await leases.claimNext('worker-2', at, 30_000))?.runId, parked, 'cancellation of a parked run is still processed');
}));

test('SQLite settlement: the last awaited child wakes the parked parent; a finished parent cancels live children', () => withDatabase(async pool => {
  await migrateSqlitePrototype(pool);
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'waiting_for_agents');
  await pool.query(`UPDATE viper_engine.runs SET lease_owner = 'w', lease_expires_at_ms = 9 WHERE id = 'parent'`);
  for (const [id, key] of [['c1', 'k1'], ['c2', 'k2'], ['c3', 'k3']] as const) {
    await run(pool, id, id === 'c3' ? 'waiting_for_approval' : 'running', ['parent', 'parent', 1, 'explorer', key]);
  }
  const link = (id: string, to: string) => pool.query(`INSERT INTO viper_engine.run_links (id, from_run_id, to_run_id, actor_id, app_id,
    tenant_key, kind, created_at_ms) VALUES (?, 'parent', ?, ?, ?, ?, 'awaits', 1)`, [id, to, ...OWNER]);
  await link('a1', 'c1');
  await link('a2', 'c2');
  const row = async (id: string) => ({ ...(await pool.query(`SELECT status, revision, lease_owner, lease_fence, cancel_requested_at_ms
    FROM viper_engine.runs WHERE id = ?`, [id])).rows[0] as Record<string, unknown> });
  const before = await row('parent');

  await pool.query(`UPDATE viper_engine.runs SET status = 'completed', updated_at_ms = 50 WHERE id = 'c1'`);
  assert.equal((await row('parent'))['status'], 'waiting_for_agents', 'one awaited child is still open');
  await pool.query(`UPDATE viper_engine.runs SET status = 'failed', updated_at_ms = 60 WHERE id = 'c2'`);
  const woken = await row('parent');
  assert.equal(woken['status'], 'running');
  assert.equal(woken['revision'], Number(before['revision']) + 1);
  assert.equal(woken['lease_owner'], null);
  assert.equal(woken['lease_fence'], Number(before['lease_fence']) + 1);
  const open = await pool.query(`SELECT count(*) AS n FROM viper_engine.run_links WHERE kind = 'awaits' AND satisfied_at_ms IS NULL`);
  assert.equal((open.rows[0] as { n: number }).n, 0);

  await pool.query(`UPDATE viper_engine.runs SET status = 'completed', updated_at_ms = 70 WHERE id = 'parent'`);
  assert.equal((await row('c3'))['cancel_requested_at_ms'], 70, 'a live child of a finished parent is asked to cancel');
  assert.equal((await row('c1'))['cancel_requested_at_ms'], null, 'a finished child is left alone');
  const leases = new SqliteRunLeaseStore(pool, () => 100);
  assert.equal((await leases.claimNext('cancel-worker', 100, 30_000))?.runId, 'c3',
    'a child waiting for approval can be claimed for cancellation');
}));

test('SQLite park guard: a parent parking after its children already settled is woken at once', () => withDatabase(async pool => {
  await migrateSqlitePrototype(pool);
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'running');
  await run(pool, 'c1', 'running', ['parent', 'parent', 1, 'explorer', 'k1']);
  await pool.query(`INSERT INTO viper_engine.run_links (id, from_run_id, to_run_id, actor_id, app_id, tenant_key, kind, created_at_ms)
    VALUES ('a1', 'parent', 'c1', ?, ?, ?, 'awaits', 1)`, OWNER);
  // The child settles while the parent is still running (before it parks): nobody is woken yet.
  await pool.query(`UPDATE viper_engine.runs SET status = 'completed', updated_at_ms = 5 WHERE id = 'c1'`);
  await pool.query(`UPDATE viper_engine.runs SET status = 'waiting_for_agents', updated_at_ms = 6 WHERE id = 'parent'`);
  const parent = (await pool.query(`SELECT status, lease_owner FROM viper_engine.runs WHERE id = 'parent'`)).rows[0] as Record<string, unknown>;
  assert.deepEqual({ ...parent }, { status: 'running', lease_owner: null });
}));
