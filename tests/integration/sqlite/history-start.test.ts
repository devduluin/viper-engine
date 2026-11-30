import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { historyStart, historyWindow } from '../../../src/adapters/persistence/postgres/checkpoint-reader.js';
import { SqliteCheckpointReader } from '../../../src/adapters/persistence/sqlite/checkpoint-reader.js';
import { migrateSqlitePrototype } from '../../../src/adapters/persistence/sqlite/migrate.js';
import { sqliteApiDatabase } from '../../../src/bootstrap/api-database-sqlite.js';
import { testScope } from '../../support/agent/setup.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import pg from 'pg';
import type { StoredMessage } from '../../../src/contracts/state/checkpoints.js';

test('database history boundary agrees with the original window across old and active turns', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    await pool.query('CREATE TABLE viper_engine.messages (position INTEGER, conversation_id TEXT, run_id TEXT, role TEXT)');
    const roles = ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant'];
    const rows: StoredMessage[] = roles.map((role, index) => ({
      message: { id: parseId('message', `message-${index}`), role: role as 'user' | 'assistant', content: [] },
      position: index + 1, createdAt: index, ...(index >= 4 ? { runId: parseId('run', 'current') } : {}),
    }));
    for (const row of rows) {
      await pool.query('INSERT INTO viper_engine.messages VALUES ($1,$2,$3,$4)',
        [row.position, 'conversation', row.runId ?? null, row.message.role]);
    }
    for (const run of ['current', 'absent']) {
      for (const limit of [0, 1, 2, 3, 20]) {
        const runId = parseId('run', run);
        const cutoff = await historyStart(pool, 'conversation', runId, limit);
        const expected = historyWindow(rows, runId, limit);
        assert.deepEqual(rows.filter(row => row.position >= cutoff), expected, `${run} / ${limit}`);
      }
    }
  } finally { await pool.end(); }
});

test('worker checkpoint uses the host history limit and preserves the active run', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    await migrateSqlitePrototype(pool);
    const database = sqliteApiDatabase(pool);
    const scope = testScope();
    const conversationId = parseId('conversation', 'conversation-history');
    const runId = parseId('run', 'active-history');
    await database.transaction(async stores => {
      const conversation = await stores.conversations.create(scope, { id: conversationId, at: 1000 });
      assert.ok(conversation.ok);
      const previous = Array.from({ length: 8 }, (_, index) => parseMessage({
        id: `message-old-${index}`, role: 'user', content: [{ type: 'text', text: `old ${index}` }],
      }));
      const appended = await stores.messages.append(scope, conversationId, { expectedRevision: conversation.value.revision, at: 1001, messages: previous });
      assert.ok(appended.ok);
      assert.ok((await stores.runs.create(scope, { id: runId, conversationId, at: 1002, events: [] })).ok);
      assert.ok((await stores.messages.append(scope, conversationId, { expectedRevision: appended.value.revision, at: 1003, runId,
        messages: [parseMessage({ id: 'message-current', role: 'user', content: [{ type: 'text', text: 'current' }] })] })).ok);
    });
    const checkpoint = await new SqliteCheckpointReader(pool, Date.now, 2).load(scope, runId);
    assert.ok(checkpoint.ok);
    assert.deepEqual(checkpoint.value.history.map(message => message.id), ['message-old-7', 'message-current']);
    assert.deepEqual(checkpoint.value.runMessageIds, ['message-current']);
    await pool.query(`INSERT INTO viper_engine.runtime_checkpoints(run_id,actor_id,app_id,tenant_key,revision,state)
      VALUES ($1,$2,$3,$4,1,$5)`, [runId, scope.actorId, scope.appId, scope.tenantId ?? '', '{}']);
    const legacy = await new SqliteCheckpointReader(pool, Date.now, 2).load(scope, runId);
    assert.ok(legacy.ok);
    assert.equal(legacy.value.history.length, 9, 'existing runs retain the legacy history setting');
    await pool.query('UPDATE viper_engine.runtime_checkpoints SET revision=2,state=$1 WHERE run_id=$2',
      [JSON.stringify({ historyWindowFirst: 'message-old-7' }), runId]);
    const resumed = await new SqliteCheckpointReader(pool, Date.now, 5).load(scope, runId);
    assert.ok(resumed.ok);
    assert.deepEqual(resumed.value.history.map(message => message.id), ['message-old-7', 'message-current'],
      'a resumed run retains its saved boundary when configuration changes');
  } finally { await pool.end(); }
});

test('history boundary also uses PostgreSQL parameter binding', { skip: !process.env['VIPER_DB_HOST'] }, async () => {
  const client = new pg.Client({ host: process.env['VIPER_DB_HOST'], port: Number(process.env['VIPER_DB_PORT'] ?? 5432),
    user: process.env['VIPER_DB_USER'], password: process.env['VIPER_DB_PASSWORD'], database: process.env['VIPER_DB_NAME'] });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE TEMPORARY TABLE history_fixture(position integer, conversation_id text, run_id text, role text)');
    await client.query(`INSERT INTO history_fixture SELECT n, 'conv', CASE WHEN n >= 9997 THEN 'run' ELSE NULL END,
      CASE WHEN n % 2 = 1 THEN 'user' ELSE 'assistant' END FROM generate_series(1,10000) n`);
    const tx = { query: async (sql: string, values?: unknown[]) => client.query(sql.replaceAll('viper_engine.messages', 'history_fixture'), values) };
    assert.equal(await historyStart(tx, 'conv', parseId('run', 'run'), 2), 9995);
    assert.equal(await historyStart(tx, 'conv', parseId('run', 'absent'), 1), 9999);
    const rows = await client.query('SELECT position FROM history_fixture WHERE conversation_id=$1 AND position >= $2 ORDER BY position',
      ['conv', await historyStart(tx, 'conv', parseId('run', 'run'), 2)]);
    assert.equal(rows.rowCount, 6, 'only the selected history is fetched from 10,000 messages');
  } finally { await client.query('ROLLBACK'); await client.end(); }
});
