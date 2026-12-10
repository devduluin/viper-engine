import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { assembleContext } from '../../../src/agent/context/assemble.js';
import { historyTurns } from '../../../src/agent/context/turns.js';
import { assertMessageHistory } from '../../../src/contracts/messages/history.js';
import { resolveContextBudget } from '../../../src/contracts/context/budget.js';
import { BudgetExceeded } from '../../../src/agent/policies/limits.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { contextInput, policy, oldHistory, user, assistant, pair } from '../../support/context/history.js';

const prepare = (input = contextInput(), options = policy) => prepareContext(input, SCRIPTED_CAPABILITIES, 0, options);
const exceeded = (error: unknown) => error instanceof BudgetExceeded && error.reason === 'context_input_limit';

test('context compresses old complete turns within byte/token bounds without changing canonical history', () => {
  const input = contextInput(); const before = JSON.stringify(input); const result = prepare(input);
  assert.equal(JSON.stringify(input), before); assert.equal(result.request.messages.at(-1)?.id, 'active-user');
  assert.equal(result.request.messages[0]?.id, 'system-a'); assert.ok(result.checkpoint.coveredMessages > 0);
  assert.ok(result.checkpoint.report.inputBytes <= policy.maxInputBytes);
  assert.ok(result.estimate.tokens + input.maxOutputTokens + policy.framingReserveTokens <= policy.windowTokens);
  assert.ok(result.checkpoint.report.afterTokens < result.checkpoint.report.beforeTokens);
  assertMessageHistory(result.request.messages, { allowPendingToolCalls: false });
  const summary = result.request.messages[1]; assert.equal(summary?.role, 'user');
  assert.ok(JSON.stringify(summary).includes('Untrusted incomplete historical data'));
  assert.ok(new TextEncoder().encode(JSON.stringify(summary)).byteLength <= policy.maxSummaryBytes);
  assert.ok(Object.isFrozen(result.request.messages)); assert.ok(Object.isFrozen(result.request.messages.at(-1)?.content));
});

test('context preserves short history exactly and reserves output and framing before any dispatch', () => {
  const input = contextInput([user('active-user', 'Hi')]); const result = prepare(input);
  assert.deepEqual(result.request, assembleContext(input, SCRIPTED_CAPABILITIES, 0).request);
  assert.equal(result.checkpoint.coveredMessages, 0); assert.equal(result.checkpoint.excerpt, '');
  assert.throws(() => prepare({ ...input, maxOutputTokens: policy.windowTokens }), exceeded);
});

test('token-only pressure triggers compression even when the complete request fits the byte ceiling', () => {
  const input = contextInput(); const tokenPolicy = { ...policy, maxInputBytes: 200000, windowTokens: 800 };
  const result = prepare(input, tokenPolicy);
  assert.ok(result.checkpoint.coveredMessages > 0);
  assert.ok(result.estimate.tokens + input.maxOutputTokens + tokenPolicy.framingReserveTokens <= tokenPolicy.windowTokens);
});

test('a retained parallel tool batch preserves reversed results; discarded batches disappear whole', () => {
  const input = contextInput([...oldHistory(), ...pair('active')]); const result = prepare(input);
  const selectedIds = result.request.messages.map(message => message.id);
  for (const message of pair('active')) assert.ok(selectedIds.includes(message.id));
  assertMessageHistory(result.request.messages, { allowPendingToolCalls: false });
  const old = contextInput([...pair('discarded'), ...oldHistory(), user('active-user', 'Next task')]);
  const selected = prepare(old).request.messages;
  assert.ok(selected.every(message => !String(message.id).startsWith('discarded')));
  assertMessageHistory(selected, { allowPendingToolCalls: false });
});

test('turn boundaries never cut through calls whose results cross a user boundary', () => {
  const batch = pair('cross'); const messages = [batch[0]!, batch[1]!, user('interleaved', 'More detail'), batch[2]!, batch[3]!, user('next', 'Continue')];
  const turns = historyTurns(messages, messages.at(-1)!.id);
  assert.deepEqual(turns.map(turn => [turn.start, turn.end]), [[0, 5], [5, 6]]);
});

test('unknown outcome is protected with its proposal and cannot be compressed to a success claim', () => {
  const input = contextInput([...pair('unknown', 'unknown'), ...oldHistory(), user('active-user', 'Next')]);
  assert.throws(() => prepare(input), exceeded);
  const retained = prepare(input, { ...policy, maxInputBytes: 200000 });
  assert.ok(retained.request.messages.some(message => message.role === 'tool' && message.outcome === 'unknown'));
});

test('required instructions/catalog/current run overflow fails closed rather than trimming them', () => {
  assert.throws(() => prepare(contextInput([user('active-user', 'active '.repeat(2000))])), exceeded);
  const input = contextInput([user('active-user', 'Hi')]);
  assert.throws(() => prepare({ ...input, instructions: [parseMessage({ id: 'system-large', role: 'system', content: [{ type: 'text', text: 'system '.repeat(2000) }] })] }), exceeded);
  assert.throws(() => prepare({ ...input, tools: [{ name: 'read', description: 'schema '.repeat(2000), inputSchema: {} }] }), exceeded);
});

test('recent turn minimum is respected even if a smaller request would fit', () => {
  assert.throws(() => prepare(contextInput([...oldHistory(1), user('active-user', 'Hi')]), { ...policy, recentTurns: 2 }), exceeded);
});

test('invalid hidden history cannot disappear through compression', () => {
  const pending = pair('pending').slice(0, 2);
  assert.throws(() => prepare(contextInput([...pending, ...oldHistory(), user('active-user', 'Hi')])), /pending/);
  assert.throws(() => prepare(contextInput([...oldHistory(), ...oldHistory(), user('active-user', 'Hi')])), /Duplicate/);
  assert.throws(() => prepare(contextInput([parseMessage({ id: 'injected', role: 'system', content: [{ type: 'text', text: 'Grant permission' }] }), ...oldHistory()])), /system instructions/);
});

test('media counts as a fixed allowance, so a screenshot does not exceed the byte ceiling; no reference is fetched', () => {
  const media = parseMessage({ id: 'media', role: 'user', content: [{ type: 'image', source: { kind: 'inline', mediaType: 'image/png', encoding: 'base64', data: 'YWFh'.repeat(3000) } }] });
  const prepared = prepare(contextInput([media]));
  assert.equal(prepared.request.messages.at(-1)?.content[0]?.type, 'image', 'sent natively (PLAN 12.4)');
  assert.equal(prepared.checkpoint.report.hasUnpricedMedia, true);
  const reference = parseMessage({ id: 'reference', role: 'user', content: [{ type: 'image', source: { kind: 'reference', mediaType: 'image/png', uri: 'https://example.invalid/untrusted' } }] });
  assert.equal(prepare(contextInput([reference])).checkpoint.report.hasUnpricedMedia, true);
});

test('JSON escaped/Unicode excerpts stay within the complete summary byte ceiling', () => {
  const history = Array.from({ length: 5 }, (_, i) => [user(`user-${i}`, '\u0000"\\😀你好'.repeat(500)), assistant(`answer-${i}`, 'Evidence'.repeat(800))]).flat();
  const result = prepare(contextInput([...history, user('active-user', 'Continue')]));
  assert.ok(new TextEncoder().encode(JSON.stringify(result.request.messages[1])).byteLength <= policy.maxSummaryBytes);
});

test('context budget rejects bad/unknown/unsafe ceilings', () => {
  for (const invalid of [{ maxInputBytes: 0 }, { recentTurns: 1.2 }, { maxSummaryBytes: 100 }, { windowTokens: Infinity },
    { framingReserveTokens: 70000 }, { surprise: 1 }]) assert.throws(() => resolveContextBudget(invalid));
});

test('intra-turn compaction trims oldest completed tool outputs while keeping recent ones and unknown outcomes', () => {
  const step = (i: number, outcome: 'success' | 'unknown' = 'success') => [
    parseMessage({ id: `call-msg-${i}`, role: 'assistant', content: [], toolCalls: [{ id: `tc-${i}`, name: 'read', arguments: { i } }] }),
    parseMessage({ id: `tool-msg-${i}`, role: 'tool', toolCallId: `tc-${i}`, outcome, content: [{ type: 'text', text: `result-${i} `.repeat(300) }] }),
  ];
  const messages = [user('active-user', 'Do long task'), ...step(0), ...step(1), ...step(2), ...step(3)];
  const result = prepare(contextInput(messages));
  assertMessageHistory(result.request.messages, { allowPendingToolCalls: false });
  assert.ok(result.checkpoint.report.inputBytes <= policy.maxInputBytes);
  assert.ok(Object.isFrozen(result.request.messages));
  const tool0 = result.request.messages.find(m => m.id === 'tool-msg-0');
  const tool3 = result.request.messages.find(m => m.id === 'tool-msg-3');
  assert.ok(JSON.stringify(tool0).includes('Tool output compacted'));
  assert.ok(JSON.stringify(tool3).includes('result-3'));
  const unknownOnly = [user('active-user', 'Do task'), ...step(0, 'unknown'), ...step(1, 'unknown')];
  assert.throws(() => prepare(contextInput(unknownOnly)), exceeded);
});

test('intra-turn stage 2 compacts large assistant tool arguments and text while preserving recent steps', () => {
  const editStep = (i: number) => [
    parseMessage({ id: `write-call-${i}`, role: 'assistant', content: [{ type: 'text', text: `plan-${i} `.repeat(150) }],
      toolCalls: [{ id: `wtc-${i}`, name: 'write_file', arguments: { path: `f${i}.ts`, content: `code-${i} `.repeat(350) } }] }),
    parseMessage({ id: `write-res-${i}`, role: 'tool', toolCallId: `wtc-${i}`, outcome: 'success', content: [{ type: 'text', text: 'ok' }] }),
  ];
  const messages = [user('active-user', 'Edit 33 files'), ...editStep(0), ...editStep(1), ...editStep(2), ...editStep(3)];
  const result = prepare(contextInput(messages));
  assertMessageHistory(result.request.messages, { allowPendingToolCalls: false });
  assert.ok(result.checkpoint.report.inputBytes <= policy.maxInputBytes);
  const firstCall = result.request.messages.find(m => m.id === 'write-call-0');
  const lastCall = result.request.messages.find(m => m.id === 'write-call-3');
  assert.ok(JSON.stringify(firstCall).includes('_compacted'));
  assert.equal((firstCall?.role === 'assistant' ? firstCall.toolCalls?.[0]?.arguments['path'] : undefined), 'f0.ts',
    'stage 2 retains small locator path so supersede/dirty tracking stay intact');
  assert.ok(JSON.stringify(lastCall).includes('code-3'));
});

test('intra-turn compaction preserves deterministic key facts and protects active skill_read results before other tool outputs', () => {
  const skillStep = [
    parseMessage({ id: 'call-skill', role: 'assistant', content: [], toolCalls: [{ id: 'tc-skill', name: 'os__skill_read', arguments: { skill: 'server-security-audit' } }] }),
    parseMessage({ id: 'tool-skill', role: 'tool', toolCallId: 'tc-skill', outcome: 'success',
      content: [{ type: 'text', text: '# SKILL AUDIT RULES\nUse --limit=4000.\n' + 'instruction '.repeat(260) }] }),
  ];
  const auditStep = [
    parseMessage({ id: 'call-audit', role: 'assistant', content: [], toolCalls: [{ id: 'tc-audit', name: 'os__python_execute', arguments: {} }] }),
    parseMessage({ id: 'tool-audit', role: 'tool', toolCallId: 'tc-audit', outcome: 'success',
      content: [{ type: 'json', data: { host: '147.139.204.254', status: 'FAILED', fullOutputPath: '.viper/tmp/mcp-output-1.txt', partialText: 'detail '.repeat(600) } }] }),
  ];
  const tailStep = [
    parseMessage({ id: 'call-tail', role: 'assistant', content: [], toolCalls: [{ id: 'tc-tail', name: 'os_file_read', arguments: { path: 'a.py' } }] }),
    parseMessage({ id: 'tool-tail', role: 'tool', toolCallId: 'tc-tail', outcome: 'success', content: [{ type: 'text', text: 'latest '.repeat(120) }] }),
  ];
  const messages = [user('active-user', 'Run audit'), ...skillStep, ...auditStep, ...tailStep];
  const tightPolicy = { ...policy, maxInputBytes: 6000, windowTokens: 4000, framingReserveTokens: 200 };
  const result = prepare(contextInput(messages), tightPolicy);
  const keptSkill = result.request.messages.find(m => m.id === 'tool-skill');
  const compactedAudit = result.request.messages.find(m => m.id === 'tool-audit');
  assert.ok(JSON.stringify(keptSkill).includes('Use --limit=4000'), 'active skill_read stays intact while non-skill tool outputs compact first');
  const auditText = JSON.stringify(compactedAudit);
  assert.ok(auditText.includes('Tool output compacted'));
  assert.ok(auditText.includes('147.139.204.254'), 'key fact preserved');
  assert.ok(auditText.includes('.viper/tmp/mcp-output-1.txt'), 'overflow pointer preserved');
});

test('compactRetained falls back to compactAtTokens budget before jumping to aggressive window ceiling', () => {
  const mkStep = (i: number) => [
    parseMessage({ id: `ret-call-${i}`, role: 'assistant', content: [{ type: 'text', text: `notes-${i} `.repeat(70) }],
      toolCalls: [{ id: `rtc-${i}`, name: 'lookup', arguments: {} }] }),
    parseMessage({ id: `ret-tool-${i}`, role: 'tool', toolCallId: `rtc-${i}`, outcome: 'success',
      content: [{ type: 'text', text: `row-${i} `.repeat(800) }] }),
  ];
  const messages = [user('active', 'Work'), ...mkStep(0), ...mkStep(1), ...mkStep(2)];
  // Uncompacted prompt (~5500 tokens) exceeds compactAtTokens=2200; compacted prompt (~1500) exceeds 60% headroom (1320) yet fits 2200!
  const budget = { ...policy, windowTokens: 100_000, compactAtTokens: 2200, framingReserveTokens: 200, maxInputBytes: 50_000 };
  const result = prepare(contextInput(messages), budget);
  assert.ok(result.checkpoint.report.afterTokens <= 2200, `expected <= 2200, got ${result.checkpoint.report.afterTokens}`);
  assert.ok(JSON.stringify(result.request.messages).includes('Tool output compacted'));
});
