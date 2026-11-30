import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';

test('a concurrent read waits for rollback instead of observing uncommitted writes', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  let rollback = () => {};
  const release = new Promise<void>(resolve => { rollback = resolve; });
  try {
    await pool.migrate('CREATE TABLE viper_engine.demo (id INTEGER PRIMARY KEY)');
    let inserted = () => {};
    const written = new Promise<void>(resolve => { inserted = resolve; });
    const pending = pool.transaction(async tx => {
      await tx.query('INSERT INTO viper_engine.demo VALUES (1)');
      inserted();
      await release;
      throw new Error('rollback');
    });
    await written;
    const read = pool.query('SELECT id FROM viper_engine.demo');
    rollback();
    await assert.rejects(pending, /rollback/);
    assert.deepEqual((await read).rows, []);
  } finally { rollback(); await pool.end(); }
});

test('rejects recursive acquisition and releases a manually checked-out transaction', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    await pool.migrate('CREATE TABLE viper_engine.demo (id INTEGER PRIMARY KEY)');
    await assert.rejects(pool.transaction(async () => pool.query('SELECT 1')), /transaction connection/);
    const connection = await pool.connect();
    await connection.query('BEGIN IMMEDIATE');
    await connection.query('INSERT INTO viper_engine.demo VALUES (1)');
    connection.release();
    assert.deepEqual((await pool.query('SELECT id FROM viper_engine.demo')).rows, []);
    await assert.rejects(connection.query('SELECT 1'), /released/);
    await assert.rejects(pool.query('SELECT 1; SELECT 2'), /exactly one/);
  } finally { await pool.end(); }
});

test('schema version advances atomically and snapshots restore write access after failure', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    const v1 = 'CREATE TABLE viper_engine.version_demo (id INTEGER PRIMARY KEY)';
    await Promise.all([pool.migrateTo(1, v1), pool.migrateTo(1, v1)]);
    await assert.rejects(pool.migrateTo(3, ''), /from 1 to 3/);
    await assert.rejects(pool.migrateTo(2, 'ALTER TABLE viper_engine.version_demo ADD COLUMN name TEXT; SELECT * FROM missing'), /missing/);
    await pool.migrateTo(2, 'ALTER TABLE viper_engine.version_demo ADD COLUMN name TEXT');
    await assert.rejects(pool.snapshot(tx => tx.query("INSERT INTO viper_engine.version_demo VALUES (1,'wrong')")), /readonly/);
    await pool.query("INSERT INTO viper_engine.version_demo VALUES (1,'saved')");
    const result = await pool.snapshot(tx => tx.query('SELECT name FROM viper_engine.version_demo'));
    assert.equal(Reflect.get(Object(result.rows[0]), 'name'), 'saved');
  } finally { await pool.end(); }
});
