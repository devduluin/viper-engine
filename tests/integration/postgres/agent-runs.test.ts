import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { loadMigrations, migrate } from '../../../src/adapters/persistence/postgres/migrate.js';
import type { Migration } from '../../../src/adapters/persistence/postgres/migrate.js';
import { createDatabase, MIGRATIONS_DIR } from './database.js';
import type { IsolatedDatabase } from './database.js';

let migrations: readonly Migration[];
const databases: IsolatedDatabase[] = [];
const OWNER = ['actor-1', 'app-1', 'tenant-1'];
before(async () => { migrations = await loadMigrations(MIGRATIONS_DIR); });
after(async () => { await Promise.all(databases.map(database => database.drop())); });

async function fresh() {
  const database = await createDatabase({ migrated: false });
  databases.push(database);
  return database.pool;
}
type Pool = Awaited<ReturnType<typeof fresh>>;
const conv = (pool: Pool, id: string, kind = 'chat', parent: string | null = null, actor = OWNER[0]) => pool.query(
  `INSERT INTO viper_engine.conversations (id, actor_id, app_id, tenant_key, kind, parent_conversation_id)
   VALUES ($1, $2, $3, $4, $5, $6)`, [id, actor, OWNER[1], OWNER[2], kind, parent]);
const run = (pool: Pool, id: string, status: string, lineage: readonly unknown[] = [null, null, 0, null, null]) => pool.query(
  `INSERT INTO viper_engine.runs (id, actor_id, app_id, tenant_key, conversation_id, status,
   parent_run_id, root_run_id, depth, agent_profile, spawn_key) VALUES ($1, $2, $3, $4, 'conv-1', $5, $6, $7, $8, $9, $10)`,
  [id, ...OWNER, status, ...lineage]);

test('upgrading PostgreSQL from 18 keeps runs and widens status and event types', async () => {
  const pool = await fresh();
  await migrate(pool, migrations.slice(0, 18));
  await pool.query(`INSERT INTO viper_engine.conversations (id, actor_id, app_id, tenant_key) VALUES ('conv-1', $1, $2, $3)`, OWNER);
  await pool.query(`INSERT INTO viper_engine.runs (id, actor_id, app_id, tenant_key, conversation_id, status)
    VALUES ('run-old', $1, $2, $3, 'conv-1', 'completed')`, OWNER);
  assert.deepEqual((await migrate(pool, migrations)).applied, [19, 20, 21, 22, 23]);
  const old = await pool.query(`SELECT status, depth, parent_run_id FROM viper_engine.runs WHERE id = 'run-old'`);
  assert.deepEqual(old.rows[0], { status: 'completed', depth: 0, parent_run_id: null });
  const kind = await pool.query(`SELECT kind FROM viper_engine.conversations WHERE id = 'conv-1'`);
  assert.equal(kind.rows[0].kind, 'chat');
  await run(pool, 'parked', 'waiting_for_agents');
  await assert.rejects(run(pool, 'bogus', 'waiting_for_something'), /runs_status_check/);
});

test('PostgreSQL agent schema: lineage, spawn idempotency, links and child conversations', async () => {
  const pool = await fresh();
  await migrate(pool, migrations);
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'waiting_for_agents');
  await run(pool, 'child', 'queued', ['parent', 'parent', 1, 'explorer', 'k1']);
  await assert.rejects(run(pool, 'dup', 'queued', ['parent', 'parent', 1, 'explorer', 'k1']), /runs_spawn_once/);
  await assert.rejects(run(pool, 'half', 'queued', ['parent', null, 1, 'explorer', 'k2']), /runs_lineage_shape/);
  await assert.rejects(run(pool, 'orphan', 'queued', ['missing', 'missing', 1, 'explorer', 'k3']), /runs_parent_fk/);
  await assert.rejects(run(pool, 'bad', 'queued', ['parent', 'parent', 1, 'Bad Name', 'k4']), /runs_agent_profile_name/);
  await assert.rejects(pool.query(`UPDATE viper_engine.runs SET agent_profile = 'tester' WHERE id = 'child'`), /lineage is immutable/);

  const link = (id: string, kind: string, from = 'parent', to = 'child') => pool.query(`INSERT INTO viper_engine.run_links
    (id, from_run_id, to_run_id, actor_id, app_id, tenant_key, kind, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now())`,
    [id, from, to, ...OWNER, kind]);
  await link('l1', 'spawned');
  await link('l2', 'awaits');
  await assert.rejects(link('l3', 'spawned'), /run_links_once/);
  await assert.rejects(link('l4', 'messaged', 'parent', 'parent'), /run_links_distinct/);
  await assert.rejects(pool.query(`UPDATE viper_engine.run_links SET satisfied_at = now() WHERE id = 'l1'`), /run_links_satisfied_awaits/);
  await pool.query(`UPDATE viper_engine.run_links SET satisfied_at = now() WHERE id = 'l2'`);
  await assert.rejects(pool.query(`UPDATE viper_engine.run_links SET satisfied_at = now() WHERE id = 'l2'`), /satisfied once/);
  await assert.rejects(pool.query(`DELETE FROM viper_engine.run_links WHERE id = 'l1'`));

  await conv(pool, 'conv-child', 'agent', 'conv-1');
  await assert.rejects(conv(pool, 'conv-x', 'agent', null), /conversations_parent_shape/);
  await assert.rejects(conv(pool, 'conv-y', 'agent', 'conv-1', 'other-actor'), /conversations_parent_fk/);
  await assert.rejects(pool.query(`UPDATE viper_engine.conversations SET kind = 'chat', parent_conversation_id = NULL
    WHERE id = 'conv-child'`), /immutable/);
});

test('PostgreSQL settlement: the last awaited child wakes the parked parent; a finished parent cancels live children', async () => {
  const pool = await fresh();
  await migrate(pool, migrations);
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'waiting_for_agents');
  await pool.query(`UPDATE viper_engine.runs SET lease_owner = 'w', lease_expires_at = now() WHERE id = 'parent'`);
  for (const [id, key] of [['c1', 'k1'], ['c2', 'k2'], ['c3', 'k3']] as const) await run(pool, id, 'running', ['parent', 'parent', 1, 'explorer', key]);
  const link = (id: string, to: string) => pool.query(`INSERT INTO viper_engine.run_links (id, from_run_id, to_run_id, actor_id, app_id,
    tenant_key, kind, created_at) VALUES ($1, 'parent', $2, $3, $4, $5, 'awaits', now())`, [id, to, ...OWNER]);
  await link('a1', 'c1');
  await link('a2', 'c2');
  const row = async (id: string) => (await pool.query(`SELECT status, revision::int, lease_owner, lease_fence::int,
    cancel_requested_at IS NOT NULL AS cancel FROM viper_engine.runs WHERE id = $1`, [id])).rows[0];
  const before = await row('parent');
  await pool.query(`UPDATE viper_engine.runs SET status = 'completed' WHERE id = 'c1'`);
  assert.equal((await row('parent')).status, 'waiting_for_agents');
  await pool.query(`UPDATE viper_engine.runs SET status = 'failed' WHERE id = 'c2'`);
  const woken = await row('parent');
  assert.deepEqual([woken.status, woken.revision, woken.lease_owner, woken.lease_fence],
    ['running', before.revision + 1, null, before.lease_fence + 1]);
  await pool.query(`UPDATE viper_engine.runs SET status = 'completed' WHERE id = 'parent'`);
  assert.equal((await row('c3')).cancel, true);
  assert.equal((await row('c1')).cancel, false);
});

test('PostgreSQL park guard: a parent parking after its children already settled is woken at once', async () => {
  const pool = await fresh();
  await migrate(pool, migrations);
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'running');
  await run(pool, 'c1', 'running', ['parent', 'parent', 1, 'explorer', 'k1']);
  await pool.query(`INSERT INTO viper_engine.run_links (id, from_run_id, to_run_id, actor_id, app_id, tenant_key, kind, created_at)
    VALUES ('a1', 'parent', 'c1', $1, $2, $3, 'awaits', now())`, OWNER);
  await pool.query(`UPDATE viper_engine.runs SET status = 'completed' WHERE id = 'c1'`);
  await pool.query(`UPDATE viper_engine.runs SET status = 'waiting_for_agents' WHERE id = 'parent'`);
  const parent = (await pool.query(`SELECT status, lease_owner FROM viper_engine.runs WHERE id = 'parent'`)).rows[0];
  assert.deepEqual(parent, { status: 'running', lease_owner: null });
});

test('PostgreSQL: two children settling concurrently still wake the parent (settlement locks the parent first)', async () => {
  const pool = await fresh();
  await migrate(pool, migrations);
  await conv(pool, 'conv-1');
  await run(pool, 'parent', 'waiting_for_agents');
  for (const [id, key] of [['c1', 'k1'], ['c2', 'k2']] as const) await run(pool, id, 'running', ['parent', 'parent', 1, 'explorer', key]);
  for (const [id, to] of [['a1', 'c1'], ['a2', 'c2']] as const) {
    await pool.query(`INSERT INTO viper_engine.run_links (id, from_run_id, to_run_id, actor_id, app_id, tenant_key, kind, created_at)
      VALUES ($1, 'parent', $2, $3, $4, $5, 'awaits', now())`, [id, to, ...OWNER]);
  }
  const a = await pool.connect(); const b = await pool.connect();
  try {
    await a.query('BEGIN'); await b.query('BEGIN');
    await a.query(`UPDATE viper_engine.runs SET status = 'completed' WHERE id = 'c1'`);
    const second = b.query(`UPDATE viper_engine.runs SET status = 'completed' WHERE id = 'c2'`); // waits for a's parent lock
    await new Promise(resolve => setTimeout(resolve, 200));
    await a.query('COMMIT');
    await second;
    await b.query('COMMIT');
  } finally { a.release(); b.release(); }
  const parent = (await pool.query(`SELECT status FROM viper_engine.runs WHERE id = 'parent'`)).rows[0];
  assert.equal(parent.status, 'running');
});
