import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDatabase } from './database.js';
import { driver, setupRun } from './durable-fixtures.js';
import { finalText, USAGE } from '../../unit/runtime/harness.js';
import type { ModelResult } from '../../../src/contracts/models/gateway.js';

const cutOff: ModelResult = { ok: false, error: { code: 'output_limit', message: 'Model output reached max_tokens', retryable: false }, usage: USAGE };

test('durable: a cut-off answer is retried in the same delivery and the run completes with both model calls on the ledger', async () => {
  const db = await createDatabase();
  try {
    const seeded = await setupRun(db.pool, 'recover-cutoff');
    const worker = await driver(db.pool, [cutOff, finalText('Written in parts')]);
    const result = await worker.driver.runOnce('recover-cutoff');
    assert.ok(result.kind === 'settled' && result.status === 'completed', JSON.stringify(result));
    const calls = await db.pool.query('SELECT outcome, failure_code FROM viper_engine.model_calls WHERE run_id = $1 ORDER BY started_at', [seeded.runId]);
    assert.deepEqual(calls.rows.map(row => [row.outcome, row.failure_code]), [['failed', 'output_limit'], ['succeeded', null]]);
    const history = await db.pool.query(`SELECT role FROM viper_engine.messages WHERE run_id = $1 ORDER BY position`, [seeded.runId]);
    assert.deepEqual(history.rows.map(row => row.role), ['assistant'], 'the retry instruction is never stored');
  } finally { await db.drop(); }
});

test('durable: bounded cut-off retries end as a model failure instead of looping', async () => {
  const db = await createDatabase();
  try {
    const seeded = await setupRun(db.pool, 'recover-limit');
    const worker = await driver(db.pool, [cutOff, cutOff, cutOff], {}, 3);
    const result = await worker.driver.runOnce('recover-limit');
    assert.ok(result.kind === 'settled' && result.status === 'failed', JSON.stringify(result));
    const run = await db.pool.query(`SELECT payload->>'reason' AS reason FROM viper_engine.run_events WHERE run_id = $1 AND type = 'run.failed'`, [seeded.runId]);
    assert.equal(run.rows[0]?.reason, 'model_failure');
  } finally { await db.drop(); }
});
