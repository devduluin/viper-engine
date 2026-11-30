import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allocateAgentBudget } from '../../../src/agent/subagents/budget.js';

test('child allocations preserve parent reserve and cannot exceed the remaining deadline', () => {
  const remaining = { tokens: 1000, toolCalls: 10, durationMs: 5000 };
  const request = { tokens: 700, toolCalls: 7, durationMs: 5000 };
  assert.deepEqual(allocateAgentBudget(remaining, request, 0.3), request);
  assert.throws(() => allocateAgentBudget(remaining, { ...request, tokens: 701 }, 0.3), /AGENT_BUDGET_EXHAUSTED/);
  assert.throws(() => allocateAgentBudget(remaining, { ...request, durationMs: 5001 }, 0.3), /AGENT_BUDGET_EXHAUSTED/);
  assert.throws(() => allocateAgentBudget(remaining, { ...request, tokens: NaN }, 0.3), /Invalid agent budget/);
});
