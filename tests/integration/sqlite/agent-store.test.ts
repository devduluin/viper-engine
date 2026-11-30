import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { migrateSqlitePrototype } from '../../../src/adapters/persistence/sqlite/migrate.js';
import { sqliteApiDatabase } from '../../../src/bootstrap/api-database-sqlite.js';
import { agentStoreCases } from '../agent-store-cases.js';

test('SQLite AgentRunStore: spawn, idempotency, tree counts, awaits, final text, hidden child conversations', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-agent-store-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await migrateSqlitePrototype(pool);
    await agentStoreCases(sqliteApiDatabase(pool, () => 1_800_000_000_000));
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});
