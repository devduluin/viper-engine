import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { migrateDatabase, openSqliteDatabase } from '../../../src/bootstrap/database.js';
import { teamCase } from '../sub-agent-team.js';

test('SQLite: a run spawns two sub-agents, parks without a worker, is woken by the database and summarizes both reports', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-team-'));
  const pool = await openSqliteDatabase({ engine: path.join(dir, 'engine.db') });
  try { await migrateDatabase(pool); await teamCase(pool); }
  finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});
