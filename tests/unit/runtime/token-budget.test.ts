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
test('cache reads count at a tenth (their price); unavailable usage retains the reservation', () => {
  const budget = new TokenBudget(10000);
  const first = budget.reserve(1000, 1000);
  // 2500 input of which 2000 from the cache: 500 fresh + 200 for the reads + 300 output.
  budget.settle(first.reserved, { ...usage, cacheReadTokens: 2000 });
  assert.equal(budget.used, 1000);
  const second = budget.reserve(1, 100);
  budget.settle(second.reserved, { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null });
  assert.equal(budget.used, 1000 + second.reserved);
  assert.doesNotThrow(() => budget.reserve(1, 1), 'media is priced by a fixed allowance in the estimate, never rejected');
});
test('a growing conversation served from the prompt cache keeps room for the final answer', () => {
  // The dev incident: medium budget, three calls re-sending a ~39k prompt that is almost all cached.
  const budget = new TokenBudget(100000);
  for (let call = 0; call < 3; call += 1) {
    const prompt = 38000 + call * 800;
    const reserved = budget.reserve(prompt, 2048);
    const cacheRead = call === 0 ? 0 : prompt - 900;
    budget.settle(reserved.reserved, { source: 'provider', inputTokens: prompt, outputTokens: 250, totalTokens: prompt + 250,
      cacheReadTokens: cacheRead, cacheWriteTokens: call === 0 ? prompt : 900 });
  }
  assert.ok(budget.used < 50000, `used ${budget.used}`);
  // Without prompt caching every call still counts in full, as before.
  const uncached = new TokenBudget(100000);
  const reserved = uncached.reserve(38000, 2048);
  uncached.settle(reserved.reserved, { source: 'provider', inputTokens: 38000, outputTokens: 250, totalTokens: 38250 });
  assert.equal(uncached.used, 38250);
  assert.throws(() => { uncached.reserve(38000, 2048); uncached.reserve(38000, 2048); }, /token_limit/);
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
test('closing starts late enough for a long conversation, and earlier when its prompt is not cached', () => {
  const settle = (budget: TokenBudget, cacheReadTokens: number) => {
    const { reserved } = budget.reserve(60_000, 2048);
    budget.settle(reserved, { source: 'provider', inputTokens: 60_000, outputTokens: 200, totalTokens: 60_200, cacheReadTokens,
      cacheWriteTokens: 0 === cacheReadTokens ? 60_000 : 0 });
  };
  const warm = new TokenBudget(100_000);
  assert.equal(warm.shouldClose(60_000, 2048, 1024), false, 'a fresh run may call the model with tools');
  settle(warm, 0);
  assert.equal(warm.shouldClose(60_000, 2048, 1024), false, 'the cached prompt is cheap to send again');
  const cold = new TokenBudget(100_000);
  const { reserved } = cold.reserve(60_000, 2048);
  cold.settle(reserved, { source: 'provider', inputTokens: 60_000, outputTokens: 200, totalTokens: 60_200 });
  assert.equal(cold.shouldClose(60_000, 2048, 1024), true, 'an uncached prompt does not fit again');
});
