import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { assertMessageHistory } from '../../../src/contracts/messages/history.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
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

test('the cold soft-target fallback saves old tool output and replays it without rewriting the prefix', () => {
  const oldTools = [
    parseMessage({ id: 'archive-request', role: 'assistant', content: [], toolCalls: [
      { id: 'archive-call', name: 'read', arguments: { file: 'report.txt' } },
      { id: 'skill-call', name: 'skill_read', arguments: { name: 'retain' } },
      { id: 'failure-call', name: 'read', arguments: { file: 'failure.txt' } },
    ] }),
    parseMessage({ id: 'archive-result', role: 'tool', toolCallId: 'archive-call', outcome: 'success',
      content: [{ type: 'text', text: 'report.txt:42 collected\n' + 'archive noise '.repeat(8_000) }] }),
    parseMessage({ id: 'skill-result', role: 'tool', toolCallId: 'skill-call', outcome: 'success',
      content: [{ type: 'text', text: 'Required instruction. '.repeat(2_000) }] }),
    parseMessage({ id: 'failure-result', role: 'tool', toolCallId: 'failure-call', outcome: 'success',
      content: [{ type: 'text', text: 'failure.txt:15 FAILED\n' + 'trace payload '.repeat(800) }] }),
  ];
  const unknown = pair('unknown-old', 'unknown');
  const active = user('active', 'Read only. Use the report to cite the first failed line.');
  const history = [...unknown, user('archive', 'Read the report and instructions'), ...oldTools,
    user('recent', 'Retain recent evidence'), assistant('recent-output', 'Keep the recent result verbatim.'), active];
  const soft = { ...policy, recentTurns: 2, compactAtTokens: 8_000, framingReserveTokens: 128 };
  const full = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, policy);
  const first = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, soft);
  assert.deepEqual(first.checkpoint.intraTurn, [['archive-result', 'summary']]);
  assert.ok(first.estimate.tokens < full.estimate.tokens * 0.85);
  assert.ok(first.estimate.tokens > soft.compactAtTokens, 'the protected evidence alone exceeds the soft target');
  const archived = first.request.messages.find(message => message.id === 'archive-result');
  assert.match(JSON.stringify(archived?.content), /report\.txt:42 collected/);
  assert.deepEqual(first.request.messages.filter(message => message.id !== 'archive-result'),
    full.request.messages.filter(message => message.id !== 'archive-result'));
  const nextHistory = [...history, assistant('next', 'Checking the result')];
  const next = prepareContext(contextInput(nextHistory), SCRIPTED_CAPABILITIES, 0, soft, first.checkpoint);
  assert.deepEqual(next.request.messages.slice(0, -1), first.request.messages);
});
