import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactIntraTurn } from '../../../src/agent/context/intra-turn.js';
import { clipHead, clipTail, extractKeyFacts } from '../../../src/agent/context/key-facts.js';
import type { ContextBudget } from '../../../src/contracts/context/budget.js';
import type { MessageId } from '../../../src/contracts/identity/ids.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import type { ModelRequest } from '../../../src/contracts/models/gateway.js';

const budget = {} as ContextBudget;
const HEADER_RE = /^\[Tool output compacted \((\d+) bytes omitted\)\](?:\r?\n|$)/;
const user = (id: string, text: string) => ({ id, role: 'user', content: [{ type: 'text', text }] }) as unknown as Message;
const call = (id: string, name: string) => ({ id: `${id}-call-msg`, role: 'assistant', content: [],
  toolCalls: [{ id: `${id}-call`, name, arguments: {} }] }) as unknown as Message;
const result = (id: string, text: string) => ({ id, role: 'tool', toolCallId: `${id}-call`, outcome: 'success',
  content: [{ type: 'text', text }] }) as unknown as Message;
const step = (id: string, name: string, text: string) => [call(id, name), result(id, text)];
const request = (messages: readonly Message[]) => ({ messages, maxOutputTokens: 0 }) as unknown as ModelRequest;
const ids = (messages: readonly Message[]) => new Set(messages.map(message => message.id)) as ReadonlySet<MessageId>;
const size = (candidate: ModelRequest) => JSON.stringify(candidate.messages).length;
const textOf = (out: ModelRequest | undefined, id: string) => {
  const block = out?.messages.find(message => message.id === id)?.content[0];
  return block?.type === 'text' ? block.text : '';
};
const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test('key facts keep the tail overflow path, skip prose and never repeat lines already in the excerpt', () => {
  const rows = Array.from({ length: 200 }, (_, i) => `row ${1000 + i} value ${i}`);
  const raw = ['all good, ok and done here', ...rows, 'Output truncated; full output saved to .viper/tmp/out-123.txt'].join('\n');
  const facts = extractKeyFacts(raw);
  const excerpt = facts.slice(facts.indexOf('Excerpt: ') + 'Excerpt: '.length);
  const lines = facts.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2));
  assert.equal(lines.length, 6);
  assert.ok(lines.includes('Output truncated; full output saved to .viper/tmp/out-123.txt'));
  assert.ok(!lines.some(line => line.includes('all good')), 'lower-case prose is not a status line');
  for (const line of lines) assert.ok(!excerpt.includes(line), `fact duplicated in excerpt: ${line}`);
  const status = extractKeyFacts(['intro '.repeat(60), ...rows, 'step 3 FAILED: TypeError: x is undefined', 'exitCode: 1'].join('\n'));
  assert.match(status, /- step 3 FAILED: TypeError/);
  assert.match(status, /- exitCode: 1/);
});

test('clipping never splits a surrogate pair', () => {
  assert.equal(clipHead('a\u{1F600}', 2), 'a');
  assert.equal(clipTail('\u{1F600}b', 2), 'b');
  const raw = `${'x'.repeat(138)}\u{1F600} 1234 tail\n`.repeat(3) + `${'y'.repeat(239)}\u{1F600}`;
  assert.doesNotMatch(extractKeyFacts(`${'z'.repeat(239)}\u{1F600}\n${raw}`), lone);
});

test('final stage falls back to the header-only form viper-pro parses when key facts still do not fit', () => {
  const big = Array.from({ length: 300 }, (_, i) => `line ${1000 + i} ERROR detail .viper/tmp/f${i}.txt`).join('\n');
  const messages = [user('u', 'go'), ...step('t1', 'os__python_execute', big), ...step('t2', 'os__python_execute', big), call('end', 'noop')];
  const keyFacts = compactIntraTurn(request(messages), ids(messages), budget, () => false);
  assert.equal(keyFacts, undefined);
  const limit = (candidate: ModelRequest) => size(candidate) < 900;
  const out = compactIntraTurn(request(messages), ids(messages), budget, limit);
  assert.ok(out !== undefined);
  for (const id of ['t1', 't2']) {
    const text = textOf(out, id);
    assert.match(text, HEADER_RE);
    assert.equal(text, text.match(HEADER_RE)![0], 'header only');
  }
  assert.deepEqual(compactIntraTurn(request(messages), ids(messages), budget, limit), out, 'deterministic');
});

test('skill_read protection is prefix-stable: a ninth read never un-protects an earlier one', () => {
  const skill = (i: number) => step(`s${i}`, 'os__skill_read', `# SKILL ${i}\n${'rule '.repeat(500)}`);
  const eight = [user('u', 'go'), ...Array.from({ length: 8 }, (_, i) => skill(i + 1)).flat()];
  const nine = [...eight, ...skill(9)];
  const full = size(request(nine));
  const out = compactIntraTurn(request(nine), ids(nine), budget, candidate => size(candidate) < full - 1000);
  assert.match(textOf(out, 's1'), /^# SKILL 1/, 'earliest skill read stays protected');
  assert.match(textOf(out, 's9'), HEADER_RE, 'the read beyond the protected prefix compacts like a normal output');
});

test('stage 3 only compacts a skill_read output when that makes it smaller', () => {
  const messages = [user('u', 'go'), ...step('s1', 'skill_read', 'ok'), ...step('t1', 'read', 'data '.repeat(50))];
  const seen: string[] = [];
  const out = compactIntraTurn(request(messages), ids(messages), budget, candidate => { seen.push(textOf(candidate, 's1')); return false; });
  assert.equal(out, undefined);
  assert.ok(seen.length > 0 && seen.every(text => text === 'ok'));
});
