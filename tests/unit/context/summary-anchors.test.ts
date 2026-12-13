import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { anchoredExcerpt, messageAnchors } from '../../../src/agent/context/summary-anchors.js';
import { prefixExcerpt } from '../../../src/agent/context/summary.js';
import { parseContextCheckpoint } from '../../../src/contracts/context/parse-checkpoint.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { assistant, contextInput, oldHistory, policy, user } from '../../support/context/history.js';

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const tool = (id: string, text: string) => parseMessage({ id, role: 'tool', toolCallId: `${id}-call`, outcome: 'success', content: [{ type: 'text', text }] });

/** A long prefix whose decisive identifiers sit in the middle, where the v2 sample never looks. */
function buriedFacts(): Message[] {
  const filler = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => assistant(`${prefix}${i}`, `progress note ${i}: ${'routine work '.repeat(20)}`));
  return [user('u0', 'Audit the ledger application'), ...filler('a', 10),
    assistant('decisive', 'Deployed commit 3f9a2c1 for LDG-24M-55; edited ledger-app/modules/m17-abc.txt.\ntotal: 2758\nnilai_akhir: 84'),
    user('u1', 'Koreksi: pakai batch-11 yang terbaru'), ...filler('b', 10), user('u2', 'Lanjutkan audit'), ...filler('c', 4)];
}

test('v3 keeps identifiers restated in assistant text that the v2 sample drops', () => {
  const prefix = buriedFacts();
  const v2 = prefixExcerpt(prefix, 4096, 2), v3 = prefixExcerpt(prefix, 4096, 3);
  for (const fact of ['3f9a2c1', 'LDG-24M-55', 'ledger-app/modules/m17-abc.txt', 'total: 2758', 'nilai_akhir: 84']) {
    assert.ok(!v2.includes(fact), `v2 unexpectedly kept ${fact}`);
    assert.ok(v3.includes(fact), `v3 lost ${fact}`);
  }
  assert.match(v3, /assistant id=decisive: /);
});

test('v3 quotes every user request in order and stays within the byte allowance', () => {
  const prefix = buriedFacts();
  for (const maximum of [0, 64, 300, 1024, 4096]) {
    const excerpt = anchoredExcerpt(prefix, maximum);
    assert.ok(bytes(excerpt) <= maximum, `${maximum}: ${bytes(excerpt)} bytes`);
    assert.equal(excerpt, anchoredExcerpt(prefix, maximum), 'deterministic');
  }
  const full = anchoredExcerpt(prefix, 4096);
  const order = ['Audit the ledger application', 'Koreksi: pakai batch-11 yang terbaru', 'Lanjutkan audit'].map(text => full.indexOf(text));
  assert.ok(order.every(index => index >= 0) && order[0]! < order[1]! && order[1]! < order[2]!, JSON.stringify(order));
  assert.equal(anchoredExcerpt([], 4096), '');
});

test('secret-looking labels and values are never copied as anchors', () => {
  const anchors = messageAnchors(assistant('s', [
    'api_key: plain-looking-value', 'password = hunter2', 'Authorization: Bearer abc', 'note: sk-live1234567890abcdef',
    'blob: Zx9Kq2Lm8Np4Rt6Vw1Yb3Cd5Ef7Gh', 'value: 84', 'commit 9c1e7d2 fixed TypeError: x is undefined',
  ].join('\n')));
  assert.deepEqual(anchors.filter(anchor => /plain-looking|hunter2|Bearer|sk-live|Zx9Kq2/.test(anchor)), []);
  for (const expected of ['value: 84', '9c1e7d2', 'TypeError: x is undefined']) assert.ok(anchors.some(anchor => anchor.includes(expected)), expected);
});

test('under a tight allowance conversational anchors outrank tool output', () => {
  const prefix = [user('u', 'start'), tool('t1', 'next: modules/m01-aaa.txt\nrun id 7e7e7e7e1'), assistant('a', 'confirmed code: LDG-24M-55')];
  const tight = anchoredExcerpt(prefix, 200);
  assert.ok(tight.includes('LDG-24M-55'), tight);
  assert.ok(anchoredExcerpt(prefix, 4096).includes('modules/m01-aaa.txt'));
});

test('a v3 checkpoint round-trips, rejects tampering and upgrades a v2 checkpoint', () => {
  const anchors = { ...policy, historySummaryAnchors: true };
  const input = contextInput([...oldHistory(), user('active-user', 'Current task')]);
  const v2 = prepareContext(input, SCRIPTED_CAPABILITIES, 0, policy);
  const v3 = prepareContext(input, SCRIPTED_CAPABILITIES, 0, anchors);
  assert.ok(v3.checkpoint.coveredMessages > 0, 'fixture must exercise a compacted checkpoint');
  assert.equal(v2.checkpoint.version, 2);
  assert.equal(v3.checkpoint.version, 3);
  const saved = parseContextCheckpoint(JSON.parse(JSON.stringify(v3.checkpoint)));
  assert.deepEqual(prepareContext(input, SCRIPTED_CAPABILITIES, 0, anchors, saved), v3);
  assert.throws(() => prepareContext(input, SCRIPTED_CAPABILITIES, 0, anchors, { ...saved, excerpt: `${saved.excerpt}x` }), /excerpt changed/);
  const upgraded = prepareContext(input, SCRIPTED_CAPABILITIES, 0, anchors, v2.checkpoint);
  assert.equal(upgraded.checkpoint.version, 3);
  assert.equal(prepareContext(input, SCRIPTED_CAPABILITIES, 0, policy, v2.checkpoint).checkpoint.version, 2);
});
