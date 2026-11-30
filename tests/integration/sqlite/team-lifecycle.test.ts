import { test } from 'node:test';
import { migrateDatabase, openSqliteDatabase } from '../../../src/bootstrap/database.js';
import { teamCase } from '../sub-agent-team.js';

test('SQLite worker with one slot parks a parent and resumes it with both child reports', async () => {
  const pool = await openSqliteDatabase({ engine: ':memory:' });
  try {
    await migrateDatabase(pool);
    await teamCase(pool, 1);
  } finally {
    await pool.end();
  }
});
