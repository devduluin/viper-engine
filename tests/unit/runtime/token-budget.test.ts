import test from 'node:test';
import assert from 'node:assert/strict';
import { TokenBudget } from '../../../src/agent/policies/token-budget.js';
import { RunBudget } from '../../../src/agent/policies/budget.js';
import { resolveRunLimits } from '../../../src/agent/policies/limits.js';
import { parseBudgetState } from '../../../src/agent/policies/budget-state.js';
import { testContext } from '../../support/agent/setup.js';
import { parseBudgetProfiles } from '../../../src/bootstrap/budget-profiles.js';

const usage = { source: 'provider', inputTokens: 2500, outputTokens: 300, totalTokens: 2800 } as const;
test('reservation clips output and preflight rejects an unaffordable prompt before dispatch', () => {
  const budget = new TokenBudget(4000);
  assert.deepEqual(budget.reserve(1000, 2000), { output: 952, reserved: 4000 });
  assert.equal(budget.used, 4000);
  assert.throws(() => budget.reserve(1, 1), /token_limit/);
  budget.settle(4000, usage);
  assert.equal(budget.used, 2800);
  assert.throws(() => budget.reserve(1, 1), /token_limit/);
});
test('provider usage includes cached tokens; unavailable usage retains the reservation', () => {
  const budget = new TokenBudget(10000);
  const first = budget.reserve(1000, 1000);
  budget.settle(first.reserved, { ...usage, cacheReadTokens: 2000 });
  assert.equal(budget.used, 2800);
  const second = budget.reserve(1, 100);
  budget.settle(second.reserved, { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null });
  assert.equal(budget.used, 2800 + second.reserved);
  assert.doesNotThrow(() => budget.reserve(1, 1), 'media is priced by a fixed allowance in the estimate, never rejected');
});
test('crash reservation and selected ceilings survive budget checkpoint restore', () => {
  const input = testContext(); const limits = resolveRunLimits({ maxTotalTokens: 5000 });
  const budget = new RunBudget(limits, input.scope, input.runId);
  budget.tokens.reserve(1000, 1000);
  const saved = parseBudgetState(JSON.parse(JSON.stringify(budget.exportState())));
  const restored = new RunBudget(limits, input.scope, input.runId, saved);
  assert.equal(restored.tokens.used, 4048);
  assert.throws(() => restored.tokens.reserve(1, 100), /token_limit/);
});
test('mode profile env overrides engine defaults, rejects invalid values and enforces server hard cap', () => {
  const defaults = parseBudgetProfiles({});
  assert.equal(defaults.low.maxTotalTokens, 30000);
  assert.equal(defaults.medium.maxTotalTokens, 100000);
  assert.equal(defaults.high.maxTotalTokens, 200000);
  const configured = parseBudgetProfiles({ VIPER_RUN_LOW_MAX_TOTAL_TOKENS: '50000', VIPER_RUN_HARD_MAX_TOTAL_TOKENS: '60000' });
  assert.equal(configured.low.maxTotalTokens, 50000);
  assert.equal(configured.high.maxTotalTokens, 60000);
  for (const value of ['0', '-1', 'NaN', '100.5', '9007199254740992']) {
    assert.throws(() => parseBudgetProfiles({ VIPER_RUN_HIGH_MAX_TOTAL_TOKENS: value }));
  }
  assert.throws(() => parseBudgetProfiles({ VIPER_RUN_LOW_MAX_DURATION_MS: '2147483648' }));
});
