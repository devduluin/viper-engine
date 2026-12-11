import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { toolRecallProjection } from '../../../src/agent/context/tool-recall.js';
import { resolveContextBudget } from '../../../src/contracts/context/budget.js';
import { parseContextCheckpoint } from '../../../src/contracts/context/parse-checkpoint.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { Message, ToolResultMessage } from '../../../src/contracts/messages/message.js';
import type { JsonObject } from '../../../src/contracts/messages/json.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { assistant, contextInput, user } from '../../support/context/history.js';

function tool(id: string, data: JsonObject, outcome: ToolResultMessage['outcome'] = 'success'): readonly Message[] {
  return [parseMessage({ id: `assistant-${id}`, role: 'assistant', content: [], toolCalls: [{ id: `call-${id}`, name: 'read_record', arguments: {} }] }),
    parseMessage({ id, role: 'tool', toolCallId: `call-${id}`, outcome, content: [{ type: 'json', data }] })];
}

function evidence(messages: readonly Message[], taskId = 'task') {
  const message = messages.find(item => item.id === taskId);
  const block = message?.content[0];
  if (block?.type !== 'text' || !block.text.startsWith('{"kind":"recalled_tool_records_v1"')) return undefined;
  return JSON.parse(block.text) as { records: { sourceMessageId: string; record: string; field: string; value: unknown }[] };
}

test('recall selects previously compacted JSON fields by exact record and current task, with their original values and source', () => {
  const task = user('task', 'Laporkan byte count record R117 dan kode segel Rack M7.');
  const history = [user('older-task', 'Get line count record R117.'), ...tool('result-a', { records: [
    { record: 'R1170', metrics: { byte_count: 999999 } },
    { record: 'R117', metrics: { byte_count: 0, line_count: 29 } },
  ] }), ...tool('result-b', { rack: { id: 'M7', sealCode: 'ZX-42K' } }), task];
  const recall = toolRecallProjection(history, 2048)!;
  assert.equal(recall.complete, true);
  const projected = recall.apply([task]);
  assert.deepEqual(evidence(projected)?.records, [
    { sourceMessageId: 'result-a', record: 'r117', field: 'records.metrics.byte_count', value: 0 },
    { sourceMessageId: 'result-b', record: 'm7', field: 'rack.sealCode', value: 'ZX-42K' },
  ]);
  assert.equal(projected[0]?.role, 'user');
  assert.deepEqual(projected[0]?.content.at(-1), task.content[0]);
  assert.equal(evidence(history), undefined);
  assert.equal(recall.apply(history), history, 'do not duplicate evidence already present as JSON in the model request');
  assert.equal(toolRecallProjection(history, 100)?.complete, false);
});

test('recall follows steering and skips ambiguous identities, unconfirmed outcomes and credential fields', () => {
  const original = user('old-task', 'Get byte count record R117.');
  const records = [...tool('old', { record: 'R117', byte_count: 17 }),
    ...tool('confirmed', { record: 'R301', line_count: 42, accessToken: 'private-value', nested: { authorization: { line_count: 777 } } }),
    ...tool('ambiguous', { record: 'R301', parentId: 'R999', line_count: 83 }),
    ...tool('unconfirmed', { record: 'R301', line_count: 91 }, 'unknown')];
  const steering = user('task', 'Get line count record R301 and access token for record R301.');
  const recall = toolRecallProjection([original, ...records, steering], 2048)!;
  assert.equal(recall.complete, false);
  assert.deepEqual(evidence(recall.apply([original, steering]))?.records, [
    { sourceMessageId: 'confirmed', record: 'r301', field: 'line_count', value: 42 },
  ]);
  assert.equal(toolRecallProjection([original, ...records, user('ack', 'Proceed.')], 2048), undefined);
  assert.equal(evidence(toolRecallProjection([original, ...records, steering], 100)!.apply([steering])), undefined);
});

test('records with the same field path in separate JSON blocks retain both values', () => {
  const result = parseMessage({ id: 'combined-result', role: 'tool', toolCallId: 'call-two-blocks', outcome: 'success', content: [
    { type: 'json', data: { record: 'R117', byte_count: 17 } },
    { type: 'json', data: { record: 'R301', byte_count: 39 } },
  ] });
  const task = user('task', 'Get byte count record R117 and byte count record R301.');
  const recall = toolRecallProjection([result, task], 2048)!;
  assert.deepEqual(evidence(recall.apply([task]))?.records.map(item => [item.record, item.value]), [['r117', 17], ['r301', 39]]);
});

test('prepareContext recalls a prior JSON record after a topic change and preserves a replayable bounded checkpoint', () => {
  const history = [user('old-task', 'Collect inventory evidence.'), ...tool('archived', { record: 'R117', byte_count: 662,
    payload: 'source line '.repeat(6000) }), user('task', 'Get byte count record R117 for the new report.')];
  const limits = { windowTokens: 80_000, compactAtTokens: 8_000, inheritedHistoryTokens: 2000, recentTurns: 1,
    maxInputBytes: 1_000_000, maxSummaryBytes: 2048, framingReserveTokens: 128 };
  const input = contextInput(history);
  const baseline = prepareContext(input, SCRIPTED_CAPABILITIES, 0, limits);
  assert.ok(baseline.checkpoint.coveredMessages > 0, 'fixture must omit the previous tool turn');
  assert.equal(baseline.request.messages.some(message => message.id === 'archived'), false);
  assert.equal(evidence(baseline.request.messages), undefined);
  const enabled = { ...limits, toolRecallBytes: 2048 };
  const result = prepareContext(input, SCRIPTED_CAPABILITIES, 0, enabled);
  assert.deepEqual(evidence(result.request.messages)?.records, [
    { sourceMessageId: 'archived', record: 'r117', field: 'byte_count', value: 662 },
  ]);
  assert.ok(result.estimate.tokens + input.maxOutputTokens + limits.framingReserveTokens <= limits.compactAtTokens);
  const restored = prepareContext(input, SCRIPTED_CAPABILITIES, 0, enabled, JSON.parse(JSON.stringify(result.checkpoint)));
  assert.deepEqual(restored.request.messages, result.request.messages);
  assert.deepEqual(restored.checkpoint, result.checkpoint);
  assert.equal(resolveContextBudget(enabled).toolRecallBytes, 2048);
  assert.throws(() => resolveContextBudget({ toolRecallBytes: 8193 }), /recall exceeds byte limit/);
});

test('the tighter target applies to matching JSON evidence while other requests keep the base target', () => {
  const limits = { windowTokens: 80_000, compactAtTokens: 16_000, framingReserveTokens: 128,
    toolRecallCompactAtTokens: 6_000, toolRecallBytes: 2048 };
  const observed = [...tool('record', { record: 'R117', byte_count: 662, payload: 'result item '.repeat(4000) }),
    assistant('reviewed', 'Recorded.')];
  const prepare = (text: string) => prepareContext(contextInput([user('task', text), ...observed]), SCRIPTED_CAPABILITIES, 0, limits);
  const plain = prepare('Summarize this report.');
  assert.deepEqual(plain.checkpoint.report.toolRecall, { reason: 'no_matching_records', targetTokens: 16_000 });
  assert.ok(plain.estimate.tokens > 6000 && plain.estimate.tokens < limits.compactAtTokens, `unmatched estimate was ${plain.estimate.tokens}`);
  assert.equal(plain.checkpoint.intraTurn, undefined);
  assert.equal(evidence(plain.request.messages), undefined);
  const partial = prepare('Get byte count record R117 and line count record R301.');
  assert.deepEqual(partial.checkpoint.report.toolRecall, { reason: 'incomplete_records', targetTokens: 16_000 });
  assert.equal(partial.checkpoint.intraTurn, undefined);
  const matched = prepare('Get byte count record R117.');
  assert.deepEqual(parseContextCheckpoint(matched.checkpoint).report.toolRecall, { reason: 'matched_records', targetTokens: 6_000 });
  assert.ok(matched.estimate.tokens < limits.toolRecallCompactAtTokens);
  assert.deepEqual(evidence(matched.request.messages)?.records, [
    { sourceMessageId: 'record', record: 'r117', field: 'byte_count', value: 662 },
  ]);
  assert.throws(() => resolveContextBudget({ ...limits, toolRecallCompactAtTokens: 17_000 }), /Invalid tool recall compaction target/);
});
