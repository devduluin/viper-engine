import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { migrateSqlitePrototype } from '../../../src/adapters/persistence/sqlite/migrate.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';

test('approvals of a run are read through the run_id index, already in (created_at_ms, id) order', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-approvals-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await migrateSqlitePrototype(pool);
    const plan = (await pool.query(
      'EXPLAIN QUERY PLAN SELECT * FROM viper_engine.approvals WHERE run_id = ? ORDER BY created_at_ms, id LIMIT ?', ['run-1', 10])).rows
      .map(row => String((row as { detail: unknown }).detail)).join(' / ');
    assert.match(plan, /USING (COVERING )?INDEX approvals_by_run/, plan);
    assert.doesNotMatch(plan, /SCAN approvals/, plan);
    assert.doesNotMatch(plan, /TEMP B-TREE/, plan);
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});
