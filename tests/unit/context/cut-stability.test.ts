import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { assertMessageHistory } from '../../../src/contracts/messages/history.js';
import type { ContextCheckpoint } from '../../../src/contracts/context/checkpoint.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { contextInput, oldHistory, user, assistant } from '../../support/context/history.js';

const budget = { windowTokens: 200000, framingReserveTokens: 128, maxInputBytes: 40000, maxSummaryBytes: 2048, recentTurns: 1 };

/** One run whose current turn grows by one assistant step per model call, as a long tool-using run does. */
function simulate(steps: number, keepCheckpoint: boolean) {
  const base: Message[] = [...oldHistory(20, 1500), user('active-user', 'Current task')];
  const cuts: number[] = []; const sizes: number[] = [];
  let previous: ContextCheckpoint | undefined;
  for (let step = 0; step < steps; step++) {
    const messages = [...base, ...Array.from({ length: step }, (_, index) => assistant(`step-${index}`, `Step ${index}: ${'progress '.repeat(90)}`))];
    const result = prepareContext(contextInput(messages), SCRIPTED_CAPABILITIES, 0, budget, keepCheckpoint ? previous : undefined);
    assertMessageHistory(result.request.messages, { allowPendingToolCalls: false });
    previous = result.checkpoint; cuts.push(result.checkpoint.coveredMessages); sizes.push(result.checkpoint.report.inputBytes);
  }
  return { cuts, sizes };
}
const moves = (cuts: readonly number[]) => cuts.slice(1).filter((cut, index) => cut !== cuts[index]).length;

test('within a run the compaction cut stays put while it fits and moves in jumps, not one turn per step', () => {
  const steps = 24;
  const naive = simulate(steps, false); const stable = simulate(steps, true);
  assert.ok(naive.cuts.some(cut => cut > 0), 'fixture must exercise compaction');
  assert.ok(moves(naive.cuts) >= 6, `fixture must make the minimal cut move often (moved ${moves(naive.cuts)}x)`);
  assert.ok(moves(stable.cuts) * 3 <= moves(naive.cuts), `stable cut moved ${moves(stable.cuts)}x vs ${moves(naive.cuts)}x`);
  // A kept cut may retain more history than the minimal one (it still fits); every request stays within the budget.
  for (const size of stable.sizes) assert.ok(size <= budget.maxInputBytes);
});

test('a kept cut reproduces the identical summary message, so the cached prefix is unchanged', () => {
  const base: Message[] = [...oldHistory(20, 1500), user('active-user', 'Current task')];
  const first = prepareContext(contextInput(base), SCRIPTED_CAPABILITIES, 0, budget);
  const grown = [...base, assistant('step-0', 'small step')];
  const second = prepareContext(contextInput(grown), SCRIPTED_CAPABILITIES, 0, budget, first.checkpoint);
  assert.ok(first.checkpoint.coveredMessages > 0);
  assert.equal(second.checkpoint.coveredMessages, first.checkpoint.coveredMessages);
  const prefix = (messages: readonly Message[]) => JSON.stringify(messages.slice(0, -1));
  assert.equal(prefix(second.request.messages.slice(0, first.request.messages.length + 1)), prefix([...first.request.messages, grown.at(-1)!]));
});

test('a single user request can exceed the proactive target without being shortened or rejected', () => {
  const source = user('active-user', 'user supplied evidence '.repeat(7000));
  const result = prepareContext(contextInput([source]), SCRIPTED_CAPABILITIES, 0,
    { windowTokens: 120_000, compactAtTokens: 20_000, maxInputBytes: 1_000_000 });
  assert.ok(result.estimate.tokens > 20_000 && result.estimate.tokens < 120_000);
  assert.deepEqual(result.request.messages.at(-1), source);
});

test('an unreachable soft target relaxes in steps instead of sending the whole history up to the model window', () => {
  // Two recent turns alone exceed the target, so no cut can meet it; the older 60 turns must still be dropped.
  const recent = [user('recent-user', 'evidence '.repeat(6000)), assistant('recent-answer', 'noted'), user('active-user', 'Current task')];
  const messages: Message[] = [...oldHistory(60, 6000), ...recent];
  const policy = { windowTokens: 1_000_000, compactAtTokens: 12_000, maxInputBytes: 4_000_000, maxSummaryBytes: 2048, recentTurns: 2, framingReserveTokens: 512 };
  const uncut = prepareContext(contextInput(messages), SCRIPTED_CAPABILITIES, 0, { ...policy, compactAtTokens: 999_999 });
  const first = prepareContext(contextInput(messages), SCRIPTED_CAPABILITIES, 0, policy);
  assert.equal(uncut.checkpoint.coveredMessages, 0);
  assert.ok(first.checkpoint.coveredMessages > 0, 'old turns are summarized');
  assert.ok(first.estimate.tokens < uncut.estimate.tokens / 3, `${first.estimate.tokens} vs ${uncut.estimate.tokens}`);
  assert.deepEqual(first.request.messages.slice(-3), recent, 'recent turns stay verbatim');
  const next = prepareContext(contextInput([...messages, assistant('step-0', 'small step')]), SCRIPTED_CAPABILITIES, 0, policy, first.checkpoint);
  assert.deepEqual(next.request.messages.slice(0, first.request.messages.length), first.request.messages, 'cached prefix unchanged');
});

test('warm-cache hysteresis avoids starting an index-1 cut mid-run on large-window models for modest growth', () => {
  const history: Message[] = [...oldHistory(16, 1200), user('active-user', 'Compare architectures')];
  const policy = { windowTokens: 1_000_000, compactAtTokens: 12_000, maxInputBytes: 4_000_000, maxSummaryBytes: 2048, recentTurns: 2, framingReserveTokens: 512 };
  const first = prepareContext(contextInput(history), SCRIPTED_CAPABILITIES, 0, policy);
  assert.equal(first.checkpoint.coveredMessages, 0);
  assert.ok(first.estimate.tokens < 12_000);
  const grown = [...history, assistant('step-0', 'Checking docs '.repeat(750))];
  const grownInput = contextInput(grown);
  const midRun = prepareContext(grownInput, SCRIPTED_CAPABILITIES, 0, policy, first.checkpoint);
  assert.ok(midRun.estimate.tokens + grownInput.maxOutputTokens + policy.framingReserveTokens > policy.compactAtTokens,
    'mid-run crossed soft compactAtTokens + reserved');
  assert.equal(midRun.checkpoint.coveredMessages, 0, 'keeps warm uncut prefix instead of inserting context- summary at index 1');
  assert.equal(JSON.stringify(midRun.request.messages.slice(0, first.request.messages.length)), JSON.stringify(first.request.messages));
  const closing = prepareContext(grownInput, SCRIPTED_CAPABILITIES, 0, policy, first.checkpoint, undefined, undefined, false);
  assert.ok(closing.checkpoint.coveredMessages > 0, 'closing call still compacts strictly to soft/remaining cap');
});
