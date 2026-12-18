import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { anchoredExcerpt, anchoredFactsExcerpt, factsSection } from '../../../src/agent/context/summary-anchors.js';
import { prefixExcerpt } from '../../../src/agent/context/summary.js';
import { parseContextCheckpoint } from '../../../src/contracts/context/parse-checkpoint.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { assistant, contextInput, oldHistory, policy, user } from '../../support/context/history.js';

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const tool = (id: string, text: string) => parseMessage({ id, role: 'tool', toolCallId: `${id}-call`, outcome: 'success', content: [{ type: 'text', text }] });

/**
 * The failure mode measured on real runs: the decisive facts sit inline in assistant conclusions and tool output
 * (prose, not `label: value` lines), so v3 anchors never see them and only the user turns survive.
 */
function buriedOutcomes(): Message[] {
  const filler = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => assistant(`${prefix}${i}`, `progress note ${i}: ${'routine work '.repeat(20)}`));
  return [user('u0', 'Audit the ledger application'), ...filler('a', 8),
    assistant('outcome', 'Billing broke because shouldCompressOutput always returned false, so the measured total was 13.193 calls and each one cost about 122.812 tokens.'),
    tool('t1', 'collected 13193 model calls; fresh input 2045541 tokens; heaviest run-7339e720 used 460759'),
    user('u1', 'Lanjutkan audit'), ...filler('b', 6)];
}

test('v4 keeps inline quantities and code symbols that v3 cannot see', () => {
  const prefix = buriedOutcomes();
  const v3 = prefixExcerpt(prefix, 6144, 3), v4 = prefixExcerpt(prefix, 6144, 4);
  for (const fact of ['shouldCompressOutput', '13.193', '122.812']) {
    assert.ok(!v3.includes(fact), `v3 unexpectedly kept ${fact}`);
    assert.ok(v4.includes(fact), `v4 lost ${fact}`);
  }
  assert.ok(v4.includes('13193'), 'v4 must keep the raw count from tool output');
});

test('v4 facts stay bounded, deterministic and never copy secret values', () => {
  const prefix = [...buriedOutcomes(),
    assistant('secret', 'api_key: sk-live1234567890abcdef\npassword = hunter2\nbudget_limit_tokens: 77.031')];
  for (const maximum of [0, 64, 300, 2048, 6144]) {
    const section = factsSection(prefix, maximum);
    assert.ok(bytes(section) <= maximum, `${maximum}: ${bytes(section)} bytes`);
    assert.equal(section, factsSection(prefix, maximum), 'deterministic');
  }
  const section = factsSection(prefix, 6144);
  assert.ok(section.includes('77.031'), 'a non-secret labelled value is kept');
  assert.ok(!/sk-live|hunter2/.test(section), section);
  assert.equal(factsSection([], 6144), '');
});

test('v4 ranks a fact restated in several messages above a one-off value', () => {
  const prefix = [user('u', 'start'), assistant('a1', 'one_off_metric_abc: 918273'),
    tool('t1', 'retry_count: 45'), assistant('a2', 'again retry_count: 45'), tool('t2', 'retry_count: 45 final')];
  const tight = factsSection(prefix, 40);
  assert.ok(tight.includes('retry_count'), tight);
  assert.ok(!tight.includes('one_off_metric_abc'), tight);
  assert.ok(factsSection(prefix, 6144).includes('one_off_metric_abc'), 'wider allowance keeps it');
});

test('v4 still quotes user requests verbatim, in order, within the byte allowance', () => {
  const prefix = buriedOutcomes();
  const excerpt = anchoredFactsExcerpt(prefix, 6144);
  assert.ok(excerpt.includes('Audit the ledger application'));
  assert.ok(excerpt.includes('Lanjutkan audit'));
  const order = ['Audit the ledger application', 'Lanjutkan audit'].map(text => excerpt.indexOf(text));
  assert.ok(order[0]! >= 0 && order[0]! < order[1]!, JSON.stringify(order));
  assert.ok(excerpt.includes('[facts]'), excerpt);
  for (const maximum of [0, 128, 1024, 6144]) assert.ok(bytes(anchoredFactsExcerpt(prefix, maximum)) <= maximum);
  assert.equal(anchoredFactsExcerpt([], 10), '');
});

test('v4 is an opt-in budget key, keeps v3 checkpoints resumable and rejects excerpt tampering', () => {
  const facts = { ...policy, historySummaryAnchors: true, historySummaryFacts: true };
  const input = contextInput([...oldHistory(), user('active-user', 'Current task')]);
  const v3 = prepareContext(input, SCRIPTED_CAPABILITIES, 0, { ...policy, historySummaryAnchors: true });
  const v4 = prepareContext(input, SCRIPTED_CAPABILITIES, 0, facts);
  assert.ok(v4.checkpoint.coveredMessages > 0, 'fixture must exercise a compacted checkpoint');
  assert.equal(v3.checkpoint.version, 3);
  assert.equal(v4.checkpoint.version, 4);
  const saved = parseContextCheckpoint(JSON.parse(JSON.stringify(v4.checkpoint)));
  assert.deepEqual(prepareContext(input, SCRIPTED_CAPABILITIES, 0, facts, saved), v4);
  assert.throws(() => prepareContext(input, SCRIPTED_CAPABILITIES, 0, facts, { ...saved, excerpt: `${saved.excerpt}x` }), /excerpt changed/);
  // A checkpoint written by the previous version still resumes (and upgrades), like the v2 -> v3 path.
  const upgraded = prepareContext(input, SCRIPTED_CAPABILITIES, 0, facts, v3.checkpoint);
  assert.equal(upgraded.checkpoint.version, 4);
  assert.equal(anchoredExcerpt([], 10), '');
});