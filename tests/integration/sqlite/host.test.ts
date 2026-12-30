import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { assertSchemaReady, migrateDatabase, openSqliteDatabase } from '../../../src/bootstrap/database.js';
import { startEngineHost } from '../../../src/bootstrap/operations/host.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { parseJsonObject } from '../../../src/contracts/messages/json.js';
import { ScriptedModel } from '../../support/agent/scripted-model.js';
import { executeAll, finalText } from '../../unit/runtime/harness.js';
import { owner } from '../postgres/fixtures.js';
import { clock } from '../postgres/durable-fixtures.js';

const credential = async () => ({ ok: true, credential: { kind: 'none' } } as const);
const options = {
  engine: {
    model: { provider: 'anthropic', model: 'fixture', gateway: new ScriptedModel([{ result: finalText('SQLite worker ready') }], clock) },
    credentials: { resolve: credential, refresh: credential },
    resolveEndpoint: () => { throw new Error('Fixture has no MCP server'); },
    connections: async () => [], policy: executeAll, clock,
  },
  http: { authenticate: async (value: string) => value === 'local' ? owner : undefined,
    authorizeServer: async () => false as const, cursorSecret: Buffer.alloc(32, 5), userMemory: true },
  listen: { host: '127.0.0.1', port: 0 },
  worker: { pollMs: 20 },
} as const;

async function json(address: string, url: string, body?: unknown): Promise<Record<string, unknown>> {
  const result = await fetch(address + url, {
    headers: { authorization: 'Bearer local', 'content-type': 'application/json', 'idempotency-key': 'fixture-start' },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }), signal: AbortSignal.timeout(3000),
  });
  const view = await result.json();
  assert.ok(result.ok, JSON.stringify(view));
  return { ...parseJsonObject(view) };
}

async function waitForCompletion(address: string, id: string) {
  for (let i = 0; i < 80; i += 1) {
    const view = await json(address, `/api/v1/runs/${id}`);
    if (view['status'] === 'completed') return;
    await delay(25);
  }
  throw new Error('SQLite engine worker did not settle the run');
}

test('public engine host refuses an empty SQLite file, then runs HTTP and worker after verified migration', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-host-'));
  const engine = path.join(dir, 'engine.db');
  const pool = await openSqliteDatabase({ engine });
  try {
    await assert.rejects(startEngineHost(pool, options), { name: 'SchemaNotReadyError' });
    assert.deepEqual(await migrateDatabase(pool), { current: 7, applied: [1, 2, 3, 4, 5, 6, 7] });
    assert.deepEqual(await migrateDatabase(pool), { current: 7, applied: [] });
    const host = await startEngineHost(pool, options);
    let conversation = '';
    try {
      conversation = String((await json(host.address, '/api/v1/conversations', { title: 'Fixture' }))['conversationId']);
      const run = await json(host.address, `/api/v1/conversations/${conversation}/runs`, { input: { content: [{ type: 'text', text: 'Test' }] } });
      await waitForCompletion(host.address, String(run['runId']));
      const history = await json(host.address, `/api/v1/conversations/${conversation}`);
      assert.match(JSON.stringify(history['messages']), /SQLite worker ready/);
      assert.equal((await host.readiness()).ready, true);
    } finally { await host.close(); }
    await pool.end();
    const reopened = new SqlitePool({ engine });
    try {
      assert.equal((await assertSchemaReady(reopened)).ready, true);
      const host = await startEngineHost(reopened, options);
      try {
        const history = await json(host.address, `/api/v1/conversations/${conversation}`);
        assert.match(JSON.stringify(history['messages']), /SQLite worker ready/);
      } finally { await host.close(); }
    } finally { await reopened.end(); }
  } finally {
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('startup refuses unmanaged SQLite files and migration checksum drift', async () => {
  const pool = await openSqliteDatabase({ engine: ':memory:' });
  const unmanaged = await openSqliteDatabase({ engine: ':memory:' });
  try {
    await unmanaged.query('CREATE TABLE viper_engine.unmanaged (name TEXT)');
    await assert.rejects(migrateDatabase(unmanaged), /without a verified migration ledger/);
    await migrateDatabase(pool);
    await pool.query("UPDATE viper_engine.schema_migrations SET checksum = 'bad' WHERE version = 2");
    await assert.rejects(assertSchemaReady(pool), /checksum or identity mismatch/);
    await assert.rejects(migrateDatabase(pool), /checksum or identity mismatch/);
  } finally { await pool.end(); await unmanaged.end(); }
});

test('a valid migration ledger cannot hide a deleted SQLite guard', async () => {
  const pool = await openSqliteDatabase({ engine: ':memory:' });
  try {
    await migrateDatabase(pool);
    await pool.query('DROP TRIGGER viper_engine.approval_guard');
    await assert.rejects(assertSchemaReady(pool), /schema objects do not match/);
    await assert.rejects(migrateDatabase(pool), /schema objects do not match/);
  } finally { await pool.end(); }
});
