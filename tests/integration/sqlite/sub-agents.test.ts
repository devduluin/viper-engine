import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { migrateDatabase, openSqliteDatabase } from '../../../src/bootstrap/database.js';
import { teamCase } from '../sub-agent-team.js';

test('SQLite: restarting the host while a parent waits preserves both child reports', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-team-'));
  const pool = await openSqliteDatabase({ engine: path.join(dir, 'engine.db') });
  try { await migrateDatabase(pool); await teamCase(pool, 4, true); }
  finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});
