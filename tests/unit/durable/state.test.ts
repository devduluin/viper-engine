import assert from 'node:assert/strict';
import test from 'node:test';
import { initialState, encodeState, decodeState } from '../../../src/application/durable/state.js';
import { RunBudget } from '../../../src/agent/policies/budget.js';
import { DEFAULT_RUN_LIMITS } from '../../../src/agent/policies/limits.js';
import { indexTools } from '../../../src/agent/execution/tool-catalog.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { recoverModelFailure } from '../../../src/agent/runtime/recovery.js';
import type { LoopState } from '../../../src/agent/runtime/types.js';
import { testScope } from '../../support/agent/setup.js';
import { runtimeTool } from '../runtime/harness.js';

test('versioned state round trips ceilings, deadline, recovery and tool reports, and rejects invalid recovery data', () => {
  const state = initialState({ model: 'scripted', maxModelCalls: 4, maxOutputTokens: 512 }, 1000);
  const loop: LoopState = { history: [], appended: [], reports: [], modelCalls: 0 };
  const cutOff = { code: 'output_limit', message: 'cut', retryable: false } as const;
  assert.equal(recoverModelFailure(loop, cutOff), true);
  assert.equal(recoverModelFailure(loop, cutOff), true);
  assert.ok(loop.recovery);
  state.recovery = loop.recovery;
  state.reports = [{
    id: parseId('tool_call', 'tc-1'), name: 'lookup', status: 'failed', failureCode: 'not_found', dispatchState: 'sent_or_unknown',
    tool: { connectionId: parseId('mcp_connection', 'conn'), serverId: parseId('mcp_server', 'srv'), name: 'lookup', definitionVersion: 'v1' },
  }, {
    // A read-only mark survives a restart (the outcome rule reads it); a checkpoint saved without it decodes as before.
    id: parseId('tool_call', 'tc-2'), name: 'read', status: 'failed', failureCode: 'unknown', dispatchState: 'sent_or_unknown', readOnly: true,
    recovery: { notExecuted: true, checks: ['check-a'] },
    tool: { connectionId: parseId('mcp_connection', 'conn'), serverId: parseId('mcp_server', 'srv'), name: 'read', definitionVersion: 'v1' },
  }];
  const encoded = encodeState(state);
  assert.deepEqual(decodeState(encoded), state);
  assert.equal(decodeState(encoded).reports[1]?.readOnly, true);
  assert.equal(decodeState(encoded).reports[0]?.readOnly, undefined);
  assert.equal(Object.isFrozen(encoded), true);
  for (const patch of [
    { version: 2 }, { modelCalls: -1 }, { maxModelCalls: 0 }, { phase: 'unrecognized' },
    { recovery: { outputRetries: -1, invalidRetries: 0, transientRetries: 0, boost: 1 } },
    { recovery: { outputRetries: 0, invalidRetries: 0, transientRetries: 0, boost: 0 } },
    { recovery: { outputRetries: 0, invalidRetries: 0, transientRetries: 0, boost: 2, notice: 42 } },
    { recovery: { outputRetries: 0, invalidRetries: 0, transientRetries: 0, boost: 2, extra: true } },
  ]) {
    assert.throws(() => decodeState({ ...encoded, ...patch }));
  }
});

test('recovery notice is persisted as an ID; legacy text maps back and unknown text is dropped, never injected', () => {
  const loop: LoopState = { history: [], appended: [], reports: [], modelCalls: 0 };
  assert.equal(recoverModelFailure(loop, { code: 'output_limit', message: 'cut', retryable: false }), true);
  assert.equal(loop.recovery?.notice, 'output_limit', 'the stored value is a stable ID, not the instruction text');
  const encoded = encodeState({ ...initialState({ model: 'scripted', maxModelCalls: 4, maxOutputTokens: 512 }, 1000), recovery: loop.recovery });
  assert.equal(JSON.stringify(encoded).includes('output token limit'), false, 'no instruction text in persisted state');
  const counters = { outputRetries: 1, invalidRetries: 2, transientRetries: 3, boost: 2 };
  const legacyText = 'Your previous response could not be used (it was malformed or incomplete, possibly cut off). '
    + 'Answer again with smaller, complete tool calls or a plain answer.';
  assert.equal(decodeState({ ...encoded, recovery: { ...counters, notice: legacyText } }).recovery?.notice, 'invalid_response',
    'a run stored by engine 15d225f5 (full text) still resumes with its notice');
  for (const unknown of ['forged prompt', 'Your previous response was cut off (reworded).', 'future_notice_id']) {
    const recovery = decodeState({ ...encoded, recovery: { ...counters, notice: unknown } }).recovery;
    assert.deepEqual(recovery, counters, `unknown notice ${JSON.stringify(unknown)} is dropped and the retry counters are kept`);
  }
});

test('repetition, reserved IDs and unknown fingerprints survive immutable budget serialization', () => {
  const scope = testScope(); const runId = parseId('run', 'budget-state');
  const index = indexTools([runtimeTool('lookup')], scope);
  const budget = new RunBudget(DEFAULT_RUN_LIMITS, scope, runId);
  const id = parseId('tool_call', 'unknown-first');
  budget.step(); budget.propose([{ id, name: 'lookup', arguments: { a: 1 } }], index); budget.recordUnknown(id);
  const state = budget.exportState();
  const restored = new RunBudget(DEFAULT_RUN_LIMITS, scope, runId, state);
  const next = parseId('tool_call', 'unknown-next');
  restored.propose([{ id: next, name: 'lookup', arguments: { a: 1 } }], index);
  assert.equal(restored.isUncertain(next), true);
  assert.deepEqual(state, budget.exportState());
  assert.equal(restored.snapshot().steps, 1);
  assert.equal(restored.snapshot().toolCalls, 2);
});
