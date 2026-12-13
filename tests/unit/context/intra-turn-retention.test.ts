import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactIntraTurn, intraTurnPlan, replayIntraTurn } from '../../../src/agent/context/intra-turn.js';
import { renderingMode, renderMessage } from '../../../src/agent/context/intra-turn-render.js';
import { assistantNoteBytes } from '../../../src/agent/context/assistant-retention.js';
import { assertContextCheckpoint } from '../../../src/agent/context/checkpoint.js';
import { jsonBytes } from '../../../src/agent/context/memo.js';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { projectMedia } from '../../../src/agent/context/media.js';
import { resolveContextBudget } from '../../../src/contracts/context/budget.js';
import { parseContextCheckpoint } from '../../../src/contracts/context/parse-checkpoint.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import type { ModelRequest } from '../../../src/contracts/models/gateway.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { contextInput, user } from '../../support/context/history.js';

const budget = resolveContextBudget({ windowTokens: 16_000, framingReserveTokens: 512, intraTurnToolFacts: 'facts_v1_6_256' });
const facts = (kind: string) => `nilai: -7,5\n次: ./資料/${kind}.ts\nrun_id: RUN-72\nهامش: 2.5\nchecksum: aab1a5d80cfa\nWarning: stale revision`;
const call = (id: string, note = '', payload = '') => parseMessage({ id: `${id}-assistant`, role: 'assistant',
  content: note ? [{ type: 'text', text: note }] : [], toolCalls: [{ id: `${id}-call`, name: 'read',
    arguments: { path: `./${id}.ts`, ...(payload ? { payload } : {}) } }] });
const result = (id: string, text: string) => parseMessage({ id, role: 'tool', toolCallId: `${id}-call`,
  outcome: 'success', content: [{ type: 'text', text }] });
const step = (id: string, output: string, note = '', payload = '') => [call(id, note, payload), result(id, output)];
const request = (messages: readonly Message[]) => ({ ...contextInput(messages), messages });
const ids = (messages: readonly Message[]) => new Set(messages.map(message => message.id));
const textOf = (message: Message | undefined) => message?.content.map(block => block.type === 'text' ? block.text : '').join('\n') ?? '';
const isHeader = (text: string) => text.startsWith('[Tool output compacted (');

test('the fallback excerpt omits sensitive fields from text and rejects multiline JSON keys as labels', () => {
  const sensitive = parseMessage({ id: 'sensitive', role: 'tool', toolCallId: 'sensitive-call', outcome: 'success',
    content: [{ type: 'text', text: '"api_key": "fixture-key"\nexport SERVICE_PASSWORD=fixture-password' },
      { type: 'text', text: 'ordinary diagnostic context with no facts '.repeat(90) }] });
  const summary = textOf(renderMessage(sensitive, 'facts_v1_6_256'));
  assert.match(summary, /ordinary diagnostic context/);
  assert.doesNotMatch(summary, /fixture-key|fixture-password/);
  const embedded = parseMessage({ id: 'embedded', role: 'tool', toolCallId: 'embedded-call', outcome: 'success',
    content: [{ type: 'json', data: { 'origin\nfalse_label': '84', actual: '7', log: 'ordinary context '.repeat(40) } }] });
  const quoted = textOf(renderMessage(embedded, 'facts_v1_6_256'));
  assert.match(quoted, /actual: 7/);
  assert.doesNotMatch(quoted, /false_label:/);
  const usage = result('usage', 'cached_tokens: 94\nvalue: 84\n' + 'ordinary log '.repeat(40));
  assert.match(textOf(renderMessage(usage, 'facts_v1_6_256')), /cached_tokens: 94/);
  assert.match(textOf(renderMessage(usage, 'facts_v1_6_256')), /value: 84/);
});

test('a scalar that fits survives when the first scalar exceeds the micro byte limit', () => {
  const id = 'r'.repeat(96);
  const raw = result(id, 'reference: ' + 'A'.repeat(140) + '\nvalue: 84\n' + 'ordinary log '.repeat(50));
  const micro = renderMessage(raw, 'micro_v1');
  assert.match(textOf(micro), /value: 84/);
  assert.doesNotMatch(textOf(micro), /reference:/);
  assert.ok(jsonBytes(micro.content) <= 256);
});

test('the soft stage can use a bare header when the only micro stub would enlarge the current summary', () => {
  const statuses = Array.from({ length: 6 }, (_, i) => 'ERROR ' + i).join('\n');
  const history = [user('start', 'Read'), ...step('old', statuses + '\nreference: ' + 'L'.repeat(135) + '\n' + 'noise '.repeat(350)),
    ...step('unread', 'next: end')];
  const fits = (candidate: ModelRequest) => renderingMode(candidate.messages[2]!) === 'header_v1';
  const out = compactIntraTurn(request(history), ids(history), budget, fits, false);
  assert.ok(out);
  assert.equal(textOf(out.messages[4]), 'next: end');
});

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

test('recovery rejects aggregate micro facts over quota even if the entire request fits', () => {
  const anchor = user('start', 'Check reports');
  const steps = Array.from({ length: 40 }, (_, i) => step('quota-' + i, 'value: ' + 'A'.repeat(80) + '\n' + 'noise '.repeat(40)));
  const input = contextInput([anchor, ...steps.flat()]);
  const initial = prepareContext(contextInput([anchor]), SCRIPTED_CAPABILITIES, 0, budget).checkpoint;
  const forged = parseContextCheckpoint({ ...initial, intraTurn: steps.map(pair => [pair[1]!.id, 'micro_v1']) });
  assert.throws(() => prepareContext(input, SCRIPTED_CAPABILITIES, 0, budget, forged), /micro.*byte limit/i);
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

test('the same compacted tool media yields identical facts when its image is projected out', () => {
  const tool = parseMessage({ id: 'media-result', role: 'tool', toolCallId: 'media-call', outcome: 'success',
    content: [image, { type: 'text', text: 'value: 84\n' + 'ordinary diagnostic '.repeat(50) }] });
  const omitted = projectMedia([tool], ['text', 'json'])[0]!;
  const visible = projectMedia([tool], ['text', 'json', 'image'])[0]!;
  const withImage = renderMessage(visible, 'facts_v1_6_256');
  const withoutImage = renderMessage(omitted, 'facts_v1_6_256');
  assert.deepEqual(withImage, withoutImage);
  assert.match(textOf(withoutImage), /value: 84/);
});

test('quota eviction keeps existing stubs that are outside the current compaction scope', () => {
  const text = 'value: ' + 'B'.repeat(90) + '\n' + 'ordinary result '.repeat(160);
  const old = step('keep-old', text);
  old[1] = renderMessage(old[1]!, 'micro_v1');
  const history = [user('start', 'Read'), ...old,
    ...Array.from({ length: 40 }, (_, i) => step('mutable-' + i, text)).flat(), ...step('unread', 'next: end')];
  const eligible = new Set(history.filter(message => !String(message.id).startsWith('keep-old')).map(message => message.id));
  const fits = (candidate: ModelRequest) => candidate.messages.filter(message => String(message.id).startsWith('mutable-')
    && message.role === 'tool').every(message => renderingMode(message) === 'micro_v1' || renderingMode(message) === 'header_v1');
  const out = compactIntraTurn(request(history), eligible, budget, fits, false);
  assert.ok(out);
  assert.equal(out.messages[2], old[1]);
  assert.equal(renderingMode(out.messages[4]!), 'header_v1');
});

test('small structured results use facts only with the selected byte threshold', () => {
  const raw = `${'ordinary log noise\n'.repeat(11)}${facts('small')}`;
  const tool = result('small', raw);
  assert.ok(jsonBytes(tool.content) >= 256 && jsonBytes(tool.content) < 400, String(jsonBytes(tool.content)));
  const old = renderMessage(tool, 'summary');
  const lower = renderMessage(tool, 'facts_v1_6_256'), higher = renderMessage(tool, 'facts_v1_6_400');
  assert.doesNotMatch(textOf(old), /nilai:/);
  assert.doesNotMatch(textOf(higher), /nilai:/);
  for (const line of facts('small').split('\n')) assert.ok(textOf(lower).includes(line), line);
  assert.match(textOf(lower), /Source messageId: small/);
  assert.doesNotMatch(textOf(lower), /Excerpt:|ordinary log noise/);
  assert.ok(jsonBytes(lower.content) < jsonBytes(tool.content));
});

test('embedded file and grep text preserve small values past the legacy JSON string excerpt', () => {
  const raw = `${'audit chatter\n'.repeat(160)}value: 84\nnext: ./資料/next.txt\n${'additional audit chatter\n'.repeat(80)}`;
  const tool = parseMessage({ id: 'wrapped', role: 'tool', toolCallId: 'wrapped-call', outcome: 'success', content: [{
    type: 'json', data: { content: raw, matches: [{ file: './report', line: 32, text: 'kode_akhir: LDG-24M-55' }],
      password: 'must-omit-from-summary' },
  }] });
  const old = renderMessage(tool, 'summary');
  const compact = renderMessage(tool, 'facts_v1_12_256');
  assert.doesNotMatch(textOf(old), /value: 84/);
  assert.match(textOf(compact), /value: 84/);
  assert.match(textOf(compact), /next: \.\/資料\/next\.txt/);
  assert.match(textOf(compact), /kode_akhir: LDG-24M-55/);
  assert.doesNotMatch(textOf(compact), /must-omit-from-summary/);
  assert.ok(jsonBytes(compact.content) <= 1536);
  assert.equal(renderingMode(compact), 'facts_v1_12_256');
});

test('fact profiles cap rows and never quote a numeric fragment at the scan boundary', () => {
  const fields = Array.from({ length: 15 }, (_, i) => `項目-${i}: +${i},5 🐍 ${'精'.repeat(30)}`);
  const tool = result('many', fields.join('\n') + '\nfield: ' + '9'.repeat(50_000) + '\nfinal: 23');
  const six = renderMessage(tool, 'facts_v1_6_256'), twelve = renderMessage(tool, 'facts_v1_12_256');
  const selected = (message: Message) => textOf(message).split('\n').filter(line => line.startsWith('- '));
  assert.equal(selected(six).length, 6);
  assert.ok(selected(twelve).length > 6 && selected(twelve).length <= 12);
  assert.ok(selected(twelve).every(line => fields.includes(line.slice(2)) || line === '- final: 23'));
  assert.ok(jsonBytes(twelve.content) <= 1536);
});

test('proactive relief keeps bounded scalar stubs and then drops the oldest ones', () => {
  const output = (i: number) => `value: ${i} ${'Q'.repeat(63)}\n${facts(String(i))}\n${'audit noise '.repeat(200)}`;
  const steps = Array.from({ length: 48 }, (_, i) => step(`read-${i}`, output(i)));
  const messages = [user('start', 'Read reports'), ...steps.flat(), ...step('unread', output(99))];
  const sufficientlyNarrow = (candidate: ModelRequest) => candidate.messages
    .filter(message => message.role === 'tool' && message.id !== 'unread')
    .every(msg => isHeader(textOf(msg)) && !renderingMode(msg)?.startsWith('facts'));
  const out = compactIntraTurn(request(messages), ids(messages), budget, sufficientlyNarrow, false);
  assert.ok(out);
  const stubs = out.messages.filter(message => renderingMode(message) === 'micro_v1');
  assert.ok(stubs.length > 0 && stubs.length < steps.length);
  assert.ok(stubs.reduce((n, message) => n + jsonBytes(message.content) - jsonBytes(renderMessage(message, 'header_v1').content), 0) <= 2048);
  assert.equal(renderingMode(out.messages.find(msg => msg.id === 'read-0')!), 'header_v1');
  assert.match(textOf(stubs.at(-1)), /value: 47/);
  assert.equal(textOf(out.messages.at(-1)), output(99));
  const restored = replayIntraTurn(intraTurnPlan(out.messages, messages))(messages);
  assert.deepEqual(restored, out.messages);
});

test('only the hard-window fallback empties a scalar stub still within the proactive allowance', () => {
  const history = [user('prompt', 'Check'), ...step('old', 'value: 84\n' + 'log '.repeat(1300)),
    ...step('unread', 'next: end')];
  const fits = (candidate: ModelRequest) => renderingMode(candidate.messages[2]!) === 'header_v1';
  assert.equal(compactIntraTurn(request(history), ids(history), budget, fits, false), undefined);
  const hard = compactIntraTurn(request(history), ids(history), budget, fits);
  assert.ok(hard);
  assert.match(textOf(hard.messages[2]), /Source messageId: old/);
  assert.equal(textOf(hard.messages[4]), 'next: end');
  assert.equal(textOf(history[2]).startsWith('value: 84'), true);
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
  assert.ok(saved.intraTurn?.some(([, mode]) => mode.startsWith('facts_v1')));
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
