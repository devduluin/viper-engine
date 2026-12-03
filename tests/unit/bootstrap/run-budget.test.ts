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

test('queued token choices override effort but respect the configured hard token ceiling', async () => {
  let value: number | string = 2_500_000;
  const pool = { query: async (sql: string) => ({ rows: sql.includes('run_events')
    ? [{ token_budget: value }] : [{ effort: 'high' }] }) } as unknown as SqlPool;
  const options = { budgetProfiles: parseBudgetProfiles({ VIPER_RUN_HARD_MAX_TOTAL_TOKENS: '15000000' }) } as ViperEngineOptions;
  const select = runBudgetSelector(pool, options, DEFAULT_RUN_LIMITS);
  assert.equal((await select('r1')).limits?.maxTotalTokens, 2_500_000);
  value = 'auto';
  assert.equal((await select('r2')).limits?.maxTotalTokens, 15_000_000);
  const uncapped = { ...options, budgetProfiles: parseBudgetProfiles({ VIPER_RUN_HARD_MAX_TOTAL_TOKENS: String(Number.MAX_SAFE_INTEGER) }) };
  assert.equal((await runBudgetSelector(pool, uncapped, DEFAULT_RUN_LIMITS)('r3')).limits?.maxTotalTokens, 15_000_000);
});

test('runs with no budget option use the Auto ceiling even when the host profiles were uncapped', async () => {
  const pool = { query: async () => ({ rows: [] }) } as unknown as SqlPool;
  const unlimited = String(Number.MAX_SAFE_INTEGER);
  const options = { budgetProfiles: parseBudgetProfiles({
    VIPER_RUN_HARD_MAX_TOTAL_TOKENS: unlimited, VIPER_RUN_MEDIUM_MAX_TOTAL_TOKENS: unlimited,
  }) } as ViperEngineOptions;
  assert.equal((await runBudgetSelector(pool, options, DEFAULT_RUN_LIMITS)('r')).limits?.maxTotalTokens, 15_000_000);
});
