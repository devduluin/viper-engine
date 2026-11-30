import test from 'node:test';
import assert from 'node:assert/strict';
import { runBudgetSelector } from '../../../src/bootstrap/run-budget.js';
import { parseBudgetProfiles } from '../../../src/bootstrap/budget-profiles.js';
import { DEFAULT_RUN_LIMITS } from '../../../src/agent/policies/limits.js';
import type { ViperEngineOptions } from '../../../src/bootstrap/engine-types.js';
import type { SqlPool } from '../../../src/adapters/persistence/postgres/sql-client.js';

test('persisted composer effort selects independent budgets; absence defaults to balanced', async () => {
  let mode: string | undefined;
  const pool = { query: async () => ({ rows: [{ effort: mode }] }) } as unknown as SqlPool;
  const options = { budgetProfiles: parseBudgetProfiles({}) } as ViperEngineOptions;
  const resolve = runBudgetSelector(pool, options, DEFAULT_RUN_LIMITS);
  for (const [effort, maximum, calls] of [['low', 30000, 6], ['medium', 100000, 12], ['high', 200000, 20],
    [undefined, 100000, 12]] as const) {
    mode = effort;
    const selected = await resolve('trusted-run');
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
  const selected = await resolve('trusted-run');
  assert.equal(selected.maxModelCalls, 3);
  assert.equal(selected.limits?.maxToolCalls, 2);
  assert.equal(selected.limits?.maxTotalTokens, 12000);
});
