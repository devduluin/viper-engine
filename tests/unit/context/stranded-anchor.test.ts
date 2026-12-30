import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { assertMessageHistory } from '../../../src/contracts/messages/history.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { assistant, contextInput, oldHistory, user } from '../../support/context/history.js';

const baseline = { windowTokens: 100_000, maxInputBytes: 1_000_000, recentTurns: 3 };
const policy = { ...baseline, inheritedHistoryTokens: 2_000 };

// A window whose first message is the anchor protects every turn, so no cut is legal and the whole
// inherited window would be sent. The alternate anchor must rescue exactly that case.
test('a stranded window-first anchor resolves to the active request', () => {
  const history = [...oldHistory(8, 3500), user('active', 'Continue the task')];
  const windowFirst = history[0]!.id;
  const full = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, baseline);
  const active = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, policy);
  const stranded = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, policy, undefined, windowFirst);
  assert.equal(active.checkpoint.preserveFromMessageId, 'active');
  // The alternate anchor is adopted, so the stranded call matches the ordinary active-request call.
  assert.ok(stranded.checkpoint.coveredMessages > 0, 'the stranded window is compacted');
  assert.deepEqual(stranded.checkpoint.intraTurn, active.checkpoint.intraTurn);
  assert.deepEqual(stranded.request.messages, active.request.messages);
  assert.equal(stranded.estimate.tokens, active.estimate.tokens);
  assert.ok(stranded.estimate.tokens < full.estimate.tokens / 2);
  assertMessageHistory(stranded.request.messages, { allowPendingToolCalls: false });
});

// Documented limit: with a single user turn there is no later request to re-anchor to, so the
// window stays whole. Pinned so a future change does not silently start dropping that evidence.
test('a window-first anchor without a later request keeps the window whole', () => {
  const history = [user('run-start', 'Start the long task'),
    ...Array.from({ length: 6 }, (_, index) => assistant(`old-answer-${index}`, `Historical output ${index}: ${'archived text '.repeat(250)}`))];
  const full = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, baseline);
  const only = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, policy);
  assert.equal(only.checkpoint.preserveFromMessageId, 'run-start');
  assert.equal(only.checkpoint.coveredMessages, 0);
  assert.equal(only.estimate.tokens, full.estimate.tokens);
  assert.deepEqual(only.request.messages, full.request.messages);
});

// A checkpoint that already recorded a cut must never be re-anchored: rewinding the anchor would
// invalidate the frozen summary prefix and its digest.
test('an untouched checkpoint is the only one eligible for re-anchoring', () => {
  const history = [...oldHistory(8, 3500), user('active', 'Continue the task')];
  const first = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, policy, undefined, history[0]!.id);
  assert.ok(first.checkpoint.coveredMessages > 0);
  const next = prepareContext(contextInput([...history, assistant('work', 'Step completed')]),
    SCRIPTED_CAPABILITIES, 0, policy, first.checkpoint);
  assert.equal(next.checkpoint.preserveFromMessageId, first.checkpoint.preserveFromMessageId);
  assert.deepEqual(next.request.messages.slice(0, -1), first.request.messages);
});