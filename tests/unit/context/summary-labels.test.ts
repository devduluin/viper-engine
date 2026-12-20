import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { anchorSection, anchoredFactsExcerpt, factsSection, labeledFactsExcerpt, messageAnchors } from '../../../src/agent/context/summary-anchors.js';
import { prefixExcerpt } from '../../../src/agent/context/summary.js';
import { parseContextCheckpoint } from '../../../src/contracts/context/parse-checkpoint.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { assistant, contextInput, oldHistory, policy, user } from '../../support/context/history.js';

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const tool = (id: string, text: string) => parseMessage({ id, role: 'tool', toolCallId: `${id}-call`, outcome: 'success', content: [{ type: 'text', text }] });
const txt = (text: string) => [{ type: 'text' as const, text }];

/** Exactly what os_file_read emits: every line is prefixed with its 1-based ordinal and `|`. */
function numbered(start: number, lines: readonly string[]): string {
  return lines.map((line, i) => `${start + i}| ${line}`).join('\n');
}

/**
 * The measured defect: file tools return `32| next: ...`, the ordinal sits in front of the label, so the anchored
 * `label: value` pattern never matched and compaction kept bare numbers without their key.
 */
function lineNumberedModule(hop: number): Message[] {
  return [parseMessage({ id: `a${hop}`, role: 'assistant', content: [],
      toolCalls: [{ id: `c${hop}`, name: 'os__os_grep', arguments: { path: `ledger-app/modules/m${hop}-6sg.txt` } }] }),
    tool(`t${hop}`, numbered(32, [
      '// catatan audit: transaksi diproses sesuai SOP rekonsiliasi harian, tidak ada tindakan.',
      `value: jumlah baris file /srv/ledger-app/data/batch-${hop}.csv`,
      `next: /srv/ledger-app/modules/m${hop + 1}-6sg.txt`,
    ]))];
}

test('v5 reads labelled values out of line-numbered tool output that v3 and v4 cannot see', () => {
  const prefix = [user('u0', 'Audit the ledger application'), ...lineNumberedModule(11), ...lineNumberedModule(12)];
  const module = prefix[2]!;
  // Direct scanning: the ordinal must not hide the label.
  const anchors = messageAnchors(module, { unnumbered: true });
  assert.ok(anchors.some(anchor => anchor.startsWith('next: /srv/ledger-app/modules/m12-6sg.txt')), JSON.stringify(anchors));
  assert.ok(anchors.some(anchor => anchor.startsWith('value: jumlah baris file')), JSON.stringify(anchors));
  // v4 keeps only path fragments, never the `next:` label; v5 keeps the labelled pair.
  const v4 = prefixExcerpt(prefix, 6144, 4), v5 = prefixExcerpt(prefix, 6144, 5);
  const v4Facts = v4.slice(v4.indexOf('[facts]'), v4.indexOf('[anchors]'));
  assert.ok(!v4Facts.includes('next:') && !v4Facts.includes('value:'), `v4 facts unexpectedly kept labels: ${v4Facts}`);
  assert.ok(v5.includes('next: /srv/ledger-app/modules/m12-6sg.txt'), `v5 lost the next pointer: ${v5}`);
  assert.ok(v5.includes('value: jumlah baris file'), `v5 lost the value label: ${v5}`);
});

test('v5 keeps a value together with its key instead of emitting a bare number', () => {
  const prefix = [user('u', 'start'), tool('t1', numbered(4, ['amount: 1294', 'hop: 11', 'code: LDG-24M-55']))];
  const facts = factsSection(prefix, 4096, { unnumbered: true, labels: true });
  // The pair is there and complete; a bare repeat of the same quantity is not spent.
  assert.ok(facts.includes('amount: 1294'), facts);
  const bare = facts.split('\n').filter(line => /: 1294$/.test(line) && !line.includes('amount:'));
  assert.deepEqual(bare, [], `a bare repeat of a labelled quantity was kept: ${JSON.stringify(bare)}`);
  const v4 = factsSection(prefix, 4096);
  assert.ok(v4.includes('1294'), 'v4 does keep the bare number, which is why the pair is needed');
});

test('v5 ranks a labelled pair above a bare one-off number under a tight allowance', () => {
  const prefix = [user('u', 'start'), tool('t1', numbered(9, ['next: modules/m12-6sg.txt', 'noise: 918273']))];
  const tight = factsSection(prefix, 4096, { unnumbered: true, labels: true });
  const lines = tight.split('\n');
  assert.ok(lines[0]!.endsWith('next: modules/m12-6sg.txt'), `the labelled pointer must rank first: ${tight}`);
});

test('v5 stays bounded, deterministic and never copies secret values', () => {
  const prefix = [...lineNumberedModule(11),
    assistant('secret', numbered(1, ['api_key: sk-live1234567890abcdef', 'password: hunter2', 'budget_limit_tokens: 77.031']))];
  for (const maximum of [0, 64, 300, 2048, 6144]) {
    const excerpt = labeledFactsExcerpt(prefix, maximum);
    assert.ok(bytes(excerpt) <= maximum, `${maximum}: ${bytes(excerpt)} bytes`);
    assert.equal(excerpt, labeledFactsExcerpt(prefix, maximum), 'deterministic');
    assert.ok(!/sk-live|hunter2/.test(excerpt), `${maximum} leaked a secret: ${excerpt}`);
  }
  const excerpt = labeledFactsExcerpt(prefix, 6144);
  assert.ok(excerpt.includes('77.031'), 'a non-secret labelled value survives');
  assert.equal(labeledFactsExcerpt([], 10), '');
  for (const maximum of [0, 512, 4096]) assert.ok(bytes(anchorSection(prefix, maximum, { unnumbered: true })) <= maximum);
});

test('v5 keeps the pointers an early question asks about instead of spending the allowance on the newest third', () => {
  // The 55-hop fixture asks about positions 10, 25 and 40. Newest-first ranking kept m56..m16 and dropped all three.
  const names: Record<number, string> = { 10: 'm10-6j4', 11: 'm11-668', 25: 'm25-2v4', 26: 'm26-6j4', 40: 'm40-4zc', 41: 'm41-6io' };
  const modules = Array.from({ length: 55 }, (_unused, offset) => {
    const hop = offset + 1;
    const next = names[hop + 1] ?? `m${hop + 1}-6sg`;
    return tool(`t${hop}`, numbered(32, ['// catatan audit: transaksi diproses sesuai SOP rekonsiliasi harian.',
      `value: jumlah baris file /srv/ledger-app/data/batch-${hop}.csv`,
      `next: /srv/ledger-app/modules/${next}.txt`]));
  });
  const question = 'Dari hasil audit tadi, file mana yang menjadi next setelah ledger-app/modules/m10-6j4.txt?';
  const prefix = [user('u0', 'Audit rantai 55 hop'), ...modules, user('q1', question)];
  const excerpt = labeledFactsExcerpt(prefix, 6144);
  assert.ok(bytes(excerpt) <= 6144, `${bytes(excerpt)} bytes`);
  assert.ok(excerpt.includes('m11-668'), `the asked-about answer must fit inside maxSummaryBytes: ${excerpt.slice(0, 400)}`);
  assert.ok(excerpt.includes('m26-6j4') && excerpt.includes('m41-6io'), 'other early answers stay reachable');
  // A fact the request names must be ranked near the top, well before the newest third of the chain.
  const facts = excerpt.slice(excerpt.indexOf('[facts]'), excerpt.indexOf('[anchors]')).split('\n');
  const askedRank = facts.findIndex(line => line.includes('m10-6j4'));
  assert.ok(askedRank >= 0 && askedRank < 5, `asked fact must be ranked near the top, got ${askedRank}: ${facts.slice(0, 5)}`);
});

test('v5 links an asked file to the fact its own tool call returned, not to the newest pointer', () => {
  // The question names the file that was READ; the answer is the `next:` line of that file's output, which never
  // contains the asked name. Only the call argument links them, so ranking needs the call, not the value tokens.
  const hop = (index: number, askLine: string): Message[] => {
    const file = `ledger-app/modules/m${index}-aaa${index}.txt`;
    return [user(`u${index}`, `hop ${index}: baca ${file}`),
      parseMessage({ id: `a${index}`, role: 'assistant', content: [], toolCalls: [
        { id: `c${index}`, name: 'os__os_file_read', arguments: { path: file } }] }),
      parseMessage({ id: `t${index}`, role: 'tool', toolCallId: `c${index}`, outcome: 'success',
        content: txt(numbered(3, ['value: 12', `next: /srv/ledger-app/modules/m${index + 1}-aaa${index + 1}.txt`, askLine])) })];
  };
  const hops = Array.from({ length: 12 }, (_unused, offset) => hop(offset + 1, `hop: ${offset + 1}`)).flat();
  const filler = Array.from({ length: 6 }, (_unused, offset) => [user(`f${offset}`, `Tugas baru: jumlahkan kolom di data/b${offset}.csv`),
    assistant(`fa${offset}`, 'total: 99')]).flat();
  const question = 'q1: nama file yang ditunjuk baris next: di ledger-app/modules/m2-aaa2.txt?';
  const prefix = [...hops, ...filler, user('last', question)];
  const v4 = anchoredFactsExcerpt(prefix, 6144);
  const v5 = labeledFactsExcerpt(prefix, 6144);
  assert.ok(bytes(v5) <= 6144, `${bytes(v5)} bytes`);
  const facts = (excerpt: string): string[] => excerpt.slice(excerpt.indexOf('[facts]') + 8,
    excerpt.indexOf('[anchors]')).split('\n').filter(line => line.trim() !== '');
  const rank = (excerpt: string): number => facts(excerpt).findIndex(line => line.includes('m3-aaa3.txt') && line.includes('next:'));
  assert.equal(rank(v4), -1, 'v4 drops the asked pointer entirely');
  assert.equal(rank(v5), 0, `the asked pointer must lead the fact section: ${facts(v5).slice(0, 4)}`);
  // The tail of the chain must not crowd out the early pointer the question asks about.
  assert.ok(facts(v5).filter(line => line.includes('m11-') || line.includes('m12-')).length <= 4);
});

test('v5 is opt-in, keeps v4/v3 checkpoints resumable and rejects excerpt tampering', () => {
  const v3 = { ...policy, historySummaryAnchors: true };
  const v4 = { ...v3, historySummaryFacts: true };
  const v5 = { ...v4, historySummaryLabels: true };
  const input = contextInput([...oldHistory(), user('active-user', 'Current task')]);
  const base = prepareContext(input, SCRIPTED_CAPABILITIES, 0, v3);
  const facts = prepareContext(input, SCRIPTED_CAPABILITIES, 0, v4);
  const labels = prepareContext(input, SCRIPTED_CAPABILITIES, 0, v5);
  assert.ok(labels.checkpoint.coveredMessages > 0, 'fixture must exercise a compacted checkpoint');
  assert.equal(base.checkpoint.version, 3);
  assert.equal(facts.checkpoint.version, 4);
  assert.equal(labels.checkpoint.version, 5);
  const saved = parseContextCheckpoint(JSON.parse(JSON.stringify(labels.checkpoint)));
  assert.deepEqual(prepareContext(input, SCRIPTED_CAPABILITIES, 0, v5, saved), labels);
  assert.throws(() => prepareContext(input, SCRIPTED_CAPABILITIES, 0, v5, { ...saved, excerpt: `${saved.excerpt}x` }), /excerpt changed/);
  // Older checkpoints still resume under their own version and upgrade to the configured one.
  assert.equal(prepareContext(input, SCRIPTED_CAPABILITIES, 0, v5, facts.checkpoint).checkpoint.version, 5);
  assert.equal(prepareContext(input, SCRIPTED_CAPABILITIES, 0, v5, base.checkpoint).checkpoint.version, 5);
  // A v5 checkpoint re-validated under a v4 budget is rejected, not silently accepted with a different excerpt.
  const v4Again = prepareContext(input, SCRIPTED_CAPABILITIES, 0, v4, saved);
  assert.notEqual(`${v4Again.checkpoint.version}:${v4Again.checkpoint.excerpt.slice(0, 40)}`,
    `${saved.version}:${saved.excerpt.slice(0, 40)}`, 'a v5 checkpoint must not resume as v4');
});