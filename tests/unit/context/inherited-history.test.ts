import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { assertMessageHistory } from '../../../src/contracts/messages/history.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { assistant, contextInput, oldHistory, pair, user } from '../../support/context/history.js';

const baseline = { windowTokens: 100_000, maxInputBytes: 1_000_000, recentTurns: 3 };
const policy = { ...baseline, inheritedHistoryTokens: 2_000 };

test('new run condenses inherited turns once and keeps the active request and recent exchanges', () => {
  const history = [...oldHistory(12, 3500), user('active', 'Continue the task')];
  const full = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, baseline);
  const first = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, policy);
  assert.ok(first.checkpoint.coveredMessages > 0);
  assert.ok(first.estimate.tokens < full.estimate.tokens / 2);
  assert.match(first.checkpoint.excerpt, /Original request 0/);
  assert.deepEqual(first.request.messages.slice(-5), history.slice(-5));
  assertMessageHistory(first.request.messages, { allowPendingToolCalls: false });
  const next = prepareContext(contextInput([...history, assistant('work', 'Step completed')]), SCRIPTED_CAPABILITIES, 0, policy, first.checkpoint);
  assert.deepEqual(next.request.messages.slice(0, -1), first.request.messages);
});

test('inherited target is soft when recent or unresolved evidence needs more room', () => {
  const blocked = pair('unresolved', 'unknown');
  const latest = user('active', 'Fresh evidence '.repeat(3000));
  const history = [...oldHistory(8, 3500), ...blocked, ...oldHistory(2, 1000).map((_, index) =>
    index % 2 === 0 ? user(`recent-${index}`, 'recent') : assistant(`recent-${index}`, 'result')), latest];
  const first = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, policy);
  assert.ok(first.estimate.tokens > policy.inheritedHistoryTokens);
  assert.deepEqual(first.request.messages.slice(-9, -5), blocked);
  assert.deepEqual(first.request.messages.at(-1), latest);
});
