import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactIntraTurn, intraTurnPlan, replayIntraTurn } from '../../../src/agent/context/intra-turn.js';
import { renderingMode } from '../../../src/agent/context/intra-turn-render.js';
import { assistantNoteBytes } from '../../../src/agent/context/assistant-retention.js';
import { assertContextCheckpoint } from '../../../src/agent/context/checkpoint.js';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { resolveContextBudget } from '../../../src/contracts/context/budget.js';
import { parseContextCheckpoint } from '../../../src/contracts/context/parse-checkpoint.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { contextInput, user } from '../../support/context/history.js';

const budget = resolveContextBudget({ windowTokens: 16_000, framingReserveTokens: 512 });
const call = (id: string, note = '', payload = '') => parseMessage({ id: `${id}-assistant`, role: 'assistant',
  content: note ? [{ type: 'text', text: note }] : [], toolCalls: [{ id: `${id}-call`, name: 'read',
    arguments: { path: `./${id}.ts`, ...(payload ? { payload } : {}) } }] });
const result = (id: string, text: string) => parseMessage({ id, role: 'tool', toolCallId: `${id}-call`,
  outcome: 'success', content: [{ type: 'text', text }] });
const step = (id: string, output: string, note = '', payload = '') => [call(id, note, payload), result(id, output)];
const request = (messages: readonly Message[]) => ({ ...contextInput(messages), messages });
const ids = (messages: readonly Message[]) => new Set(messages.map(message => message.id));
const textOf = (message: Message | undefined) => message?.content.map(block => block.type === 'text' ? block.text : '').join('\n') ?? '';

test('recovery refuses a checkpoint that would compact pending or unknown tool proposals', () => {
  const anchor = user('start', 'Check a result');
  const proposed = call('unresolved', 'Working note', 'arguments '.repeat(80));
  const unknown = parseMessage({ id: 'unresolved-result', role: 'tool', toolCallId: 'unresolved-call',
    outcome: 'unknown', content: [{ type: 'text', text: 'Outcome could not be confirmed' }] });
  const saved = prepareContext(contextInput([anchor]), SCRIPTED_CAPABILITIES, 0, budget).checkpoint;
  for (const suffix of [[proposed], [proposed, unknown]]) {
    const input = contextInput([anchor, ...suffix]);
    const forged = parseContextCheckpoint({ ...saved, intraTurn: [[proposed.id, 'args_only_v1']] });
    assert.throws(() => assertContextCheckpoint(input, forged, budget), /unresolved/);
  }
});

const image = { type: 'image', source: { kind: 'reference', mediaType: 'image/png', uri: 'fixture://photo' } };

test('assistant media placeholders never enter the persisted short-note allowance', () => {
  const proposal = parseMessage({ id: 'media-note', role: 'assistant',
    content: [image], toolCalls: [{ id: 'photo-call', name: 'read', arguments: { detail: 'long argument '.repeat(200) } }] });
  const history = [user('start', 'Inspect tools'), proposal, result('photo', 'ready'),
    ...Array.from({ length: 10 }, (_, i) => step('extra-' + i, 'ok', 'note ' + i, 'x'.repeat(1000))).flat()];
  const input = contextInput(history);
  const capabilities = { ...SCRIPTED_CAPABILITIES, contentTypes: ['text', 'json'] as const };
  const options = { ...budget, maxInputBytes: 6500, intraTurnAssistantNotes: true };
  const first = prepareContext(input, capabilities, 0, options);
  const saved = parseContextCheckpoint(JSON.parse(JSON.stringify(first.checkpoint)));
  assert.ok(saved.intraTurn?.some(([, mode]) => mode === 'args_only_v1'));
  assert.equal(saved.intraTurn?.some(([id, mode]) => id === proposal.id && mode === 'args_only_v1'), false);
  assert.deepEqual(prepareContext(input, capabilities, 0, options, saved).request.messages, first.request.messages);
});

test('assistant protection is bounded, preserves anchors and never regrows a compacted prefix', () => {
  const payload = 'arguments '.repeat(125);
  const notes = Array.from({ length: 12 }, (_, i) => step(`read-${i}`, 'ok', `note ${i} ${'F'.repeat(680)}`, payload));
  const all = [user('start', 'Read and accumulate'), ...notes.flat()];
  const testNotes = (input: readonly Message[]) => {
    const out = compactIntraTurn(request(input), ids(input), { ...budget, intraTurnAssistantNotes: true },
      candidate => candidate.messages.filter(msg => msg.role === 'assistant').slice(0, -1).every(msg =>
        msg.toolCalls?.[0]?.arguments['_compacted'] === true), false);
    assert.ok(out);
    return out;
  };
  const first = testNotes(all.slice(0, 17));
  assert.match(textOf(first.messages[1]), /^note 0/);
  const remembered = first.messages.filter(msg => renderingMode(msg) === 'args_only_v1');
  assert.ok(remembered.length > 0);
  assert.ok(remembered.reduce((n, msg) => n + assistantNoteBytes(msg), 0) <= 4096);
  assert.equal(textOf(first.messages.find(msg => msg.id === 'read-6-assistant')), '[Assistant text compacted]');
  const plan = intraTurnPlan(first.messages, all);
  const next = testNotes(replayIntraTurn(plan)(all));
  for (const [id, mode] of plan) {
    const projected = next.messages.find(msg => msg.id === id)!;
    assert.equal(renderingMode(projected), mode, id);
    assert.deepEqual(projected, first.messages.find(msg => msg.id === id));
  }
  assert.deepEqual(remembered[0]?.role === 'assistant' && remembered[0].toolCalls?.[0]?.arguments,
    { _compacted: true, path: './read-0.ts' });
});

test('prepared checkpoint roundtrips the selected renderers and keeps disabled short requests unchanged', () => {
  const messages = [user('start', 'Review'), ...Array.from({ length: 14 }, (_, i) =>
    step(`read-${i}`, `value: ${i}\n${'irrelevant noise '.repeat(420)}`, `note: ${i}`, 'x'.repeat(1300))).flat()];
  const options = { ...budget, maxInputBytes: 12_000, intraTurnAssistantNotes: true };
  const input = contextInput(messages);
  const out = prepareContext(input, SCRIPTED_CAPABILITIES, 0, options);
  const saved = parseContextCheckpoint(JSON.parse(JSON.stringify(out.checkpoint)));
  assert.ok(saved.intraTurn?.some(([, mode]) => mode === 'summary'));
  assert.ok(saved.intraTurn?.some(([, mode]) => mode === 'args_only_v1'));
  const restarted = prepareContext(input, SCRIPTED_CAPABILITIES, 0, options, saved);
  assert.deepEqual(restarted.request.messages, out.request.messages);
  assert.deepEqual(restarted.checkpoint.intraTurn, saved.intraTurn);
  assert.throws(() => parseContextCheckpoint({ ...saved, intraTurn: [['read-1', 'arbitrary']] }), /Invalid intra-turn/);
  assert.throws(() => prepareContext(input, SCRIPTED_CAPABILITIES, 0, options,
    parseContextCheckpoint({ ...saved, intraTurn: [['read-2', 'args_only_v1']] })), /eligible retained work/);
  const small = contextInput([user('small-task', 'Ping')]);
  assert.deepEqual(prepareContext(small, SCRIPTED_CAPABILITIES, 0, options),
    prepareContext(small, SCRIPTED_CAPABILITIES, 0, { maxInputBytes: 12_000, windowTokens: 16_000, framingReserveTokens: 512 }));
});

