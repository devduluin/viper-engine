import test from 'node:test';
import assert from 'node:assert/strict';
import { runBudgetSelector } from '../../../src/bootstrap/run-budget.js';
import { parseBudgetProfiles } from '../../../src/bootstrap/budget-profiles.js';
import { DEFAULT_RUN_LIMITS } from '../../../src/agent/policies/limits.js';
import type { ViperEngineOptions } from '../../../src/bootstrap/engine-types.js';
import { testScope } from '../../support/agent/setup.js';
import type { SqlPool } from '../../../src/adapters/persistence/postgres/sql-client.js';

test('persisted composer effort selects independent budgets; absence defaults to balanced', async () => {
  let mode: string | undefined;
  const pool = { query: async () => ({ rows: [{ effort: mode }] }) } as unknown as SqlPool;
  const options = { budgetProfiles: parseBudgetProfiles({}) } as ViperEngineOptions;
  const resolve = runBudgetSelector(pool, options, DEFAULT_RUN_LIMITS);
  for (const [effort, maximum, calls] of [['low', 30000, 6], ['medium', 100000, 12], ['high', 200000, 20],
    [undefined, 100000, 12]] as const) {
    mode = effort;
    const selected = await resolve('trusted-run', testScope());
    assert.equal(selected.limits?.maxTotalTokens, maximum);
    assert.equal(selected.maxModelCalls, calls);
  }
});
test('explicit host ceilings restrict a mode and are snapshotted, not relaxed by later object mutation', async () => {
  const limits = { maxToolCalls: 2, maxTotalTokens: 12000 };
  const options = { budgetProfiles: parseBudgetProfiles({}), limits, maxModelCalls: 3 } as ViperEngineOptions;
  const pool = { query: async () => ({ rows: [{ effort: 'high' }] }) } as unknown as SqlPool;
  const resolve = runBudgetSelector(pool, options, DEFAULT_RUN_LIMITS);
  limits.maxToolCalls = 100;
  const selected = await resolve('trusted-run', testScope());
  assert.equal(selected.maxModelCalls, 3);
  assert.equal(selected.limits?.maxToolCalls, 2);
  assert.equal(selected.limits?.maxTotalTokens, 12000);
});

test('the user token limit replaces the mode limit, adds rounds when raised and never passes the hard cap', async () => {
  const pool = { query: async () => ({ rows: [{ effort: 'medium' }] }) } as unknown as SqlPool;
  let limit: number | undefined;
  const options = { budgetProfiles: parseBudgetProfiles({}), runTokenLimit: async () => limit } as unknown as ViperEngineOptions;
  const resolve = runBudgetSelector(pool, options, DEFAULT_RUN_LIMITS);
  for (const [chosen, maximum, calls, duration] of [[undefined, 100000, 12, 180000], [50000, 50000, 12, 180000],
    [150000, 150000, 20, 300000], [900000, 200000, 20, 300000]] as const) {
    limit = chosen;
    const selected = await resolve('trusted-run', testScope());
    assert.deepEqual([selected.limits?.maxTotalTokens, selected.maxModelCalls, selected.limits?.maxDurationMs], [maximum, calls, duration]);
  }
  limit = 0;
  await assert.rejects(resolve('trusted-run', testScope()), RangeError);
});
