import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelFailure, ModelResult } from '../../../src/contracts/models/gateway.js';
import { TokenBudget } from '../../../src/agent/policies/token-budget.js';
import { harness, run, StubMcp, success, finalText } from './harness.js';

const UNAVAILABLE = { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } as const;
const provider = { source: 'provider', inputTokens: 900, outputTokens: 100, totalTokens: 1000 } as const;

function rejected(unbilled: boolean): ModelResult {
  const error: ModelFailure = { code: 'rate_limited', message: 'fixture', retryable: true, ...(unbilled ? { unbilled: true as const } : {}) };
  return { ok: false, error, usage: UNAVAILABLE };
}

test('settle refunds the whole reservation only for a failure the provider never billed', () => {
  const budget = new TokenBudget(100_000);
  const first = budget.reserve(1000, 1000);
  budget.settle(first.reserved, UNAVAILABLE, true);
  assert.equal(budget.used, 0, 'an unbilled failure returns its reservation');

  const second = budget.reserve(1000, 1000);
  budget.settle(second.reserved, UNAVAILABLE);
  assert.equal(budget.used, second.reserved, 'without the marker an unavailable usage stays conservative');

  const third = budget.reserve(1000, 1000);
  const before = budget.used - third.reserved;
  budget.settle(third.reserved, provider, true);
  assert.equal(budget.used, before + 1000, 'reported provider usage always wins over the marker');
});

test('a disabled budget ignores settle with the unbilled marker', () => {
  const budget = new TokenBudget(Number.MAX_SAFE_INTEGER);
  budget.settle(0, UNAVAILABLE, true);
  assert.equal(budget.used, 0);
});

test('retries of calls rejected before any output do not burn the token ceiling', async () => {
  const limits = { maxTotalTokens: 9_000 };
  const options = (frames: Parameters<typeof harness>[0]) => harness(frames, new StubMcp(() => success({})), {
    input: { limits }, deps: { retryDelaysMs: [0, 0, 0, 0] } });

  const refunded = options([rejected(true), rejected(true), rejected(true), finalText('done')]);
  const ok = await run(refunded);
  assert.equal(ok.reason, 'final_answer');
  assert.equal(refunded.model.requests.length, 4);

  const retained = options([rejected(false), rejected(false), rejected(false), finalText('done')]);
  const burned = await run(retained);
  assert.equal(burned.reason, 'token_limit', 'the same failures without the marker still exhaust the ceiling');
});
