import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bucketedCount, compactIntraTurn, intraTurnPlan, replayIntraTurn } from '../../../src/agent/context/intra-turn.js';
import type { IntraTurnCompaction } from '../../../src/contracts/context/checkpoint.js';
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
  const archive = '.viper/tmp/mcp-output-123-a1b2.txt';
  const messages = [user('u', 'go'), ...step('t1', 'os__python_execute', `${big}\nFull output saved at ${archive}`),
    ...step('t2', 'os__python_execute', big), call('end', 'noop')];
  const keyFacts = compactIntraTurn(request(messages), ids(messages), budget, () => false);
  assert.equal(keyFacts, undefined);
  const limit = (candidate: ModelRequest) => size(candidate) < 900;
  const out = compactIntraTurn(request(messages), ids(messages), budget, limit);
  assert.ok(out !== undefined);
  assert.match(textOf(out, 't1'), HEADER_RE);
  assert.ok(textOf(out, 't1').endsWith(`Full output: ${archive}`));
  assert.equal(textOf(out, 't2'), textOf(out, 't2').match(HEADER_RE)![0], 'header only without an archive');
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

test('bucketedCount rounds the minimal count up to the bucket edge, keeps the newest outputs and is a no-op without a window', () => {
  const sizes = [30, 30, 30, 30, 30, 30, 30, 30];
  assert.equal(bucketedCount(sizes, 1, 100), 3, 'outputs 1-3 end inside the first 100-byte bucket');
  assert.equal(bucketedCount(sizes, 3, 100), 3);
  assert.equal(bucketedCount(sizes, 4, 100), 6, 'next bucket ends at 200 bytes');
  assert.equal(bucketedCount(sizes, 1, 10_000), 6, 'the two newest outputs are not pulled in by rounding');
  assert.equal(bucketedCount(sizes, 7, 10_000), 7, 'the minimal fit itself is never reduced');
  assert.equal(bucketedCount(sizes, 2, 0), 2);
});

test('a growing turn rewrites the cached prefix once per bucket, not on every request', () => {
  // Realistic ratio: bucket (10% of the window = 12 KB) holds ~6-10 outputs, like 80 KB vs 5-12 KB outputs in production.
  const window = { windowTokens: 30_000 } as unknown as ContextBudget;
  const limit = 20_000;
  const fits = (candidate: ModelRequest) => size(candidate) < limit;
  const messages: Message[] = [user('u', 'go')];
  let previous: readonly Message[] | undefined;
  let saved: readonly IntraTurnCompaction[] = [];
  let rewrites = 0;
  let compactions = 0;
  for (let i = 0; i < 30; i++) {
    messages.push(...step(`t${i}`, 'os__python_execute', `${i} `.repeat(600)));
    const req = request(replayIntraTurn(saved)(messages));
    const out = fits(req) ? req : compactIntraTurn(req, ids(messages), window, fits);
    assert.ok(out !== undefined);
    if (saved.length > 0 || out !== req) compactions += 1;
    if (previous !== undefined) {
      const changed = previous.findIndex((message, index) => JSON.stringify(message) !== JSON.stringify(out.messages[index]));
      if (changed !== -1) rewrites += 1;
    }
    previous = out.messages;
    saved = intraTurnPlan(previous, messages);
  }
  assert.ok(compactions >= 15, `compaction must be active (got ${compactions})`);
  assert.ok(rewrites <= Math.ceil(compactions / 4), `prefix rewritten ${rewrites} times over ${compactions} compacted requests`);
});

test('rounding is discarded when it expands a deduplicated observation past the input limit', () => {
  const duplicate = 'data row '.repeat(640) + '\nERROR ' + 'detail '.repeat(25) + '\nWARNING ' + 'note '.repeat(25);
  const messages = [user('u', 'check'), ...['unique '.repeat(3100), 'x'.repeat(125), 'y'.repeat(125), duplicate, duplicate,
    'different '.repeat(600), 'ok'].flatMap((text, index) => step(`t${index}`, 'read', text))];
  const original = request(messages);
  const projectedSize = (candidate: ModelRequest) => {
    const seen = new Set<string>();
    return size(request(candidate.messages.map(message => {
      const block = message.content[0];
      if (message.role !== 'tool' || block?.type !== 'text' || HEADER_RE.test(block.text)) return message;
      if (seen.has(block.text)) return { ...message, content: [{ type: 'text', text: 'same earlier result '.repeat(9) }] };
      seen.add(block.text);
      return message;
    })));
  };
  const smallBucket = { windowTokens: 1000 } as ContextBudget;
  const reference = compactIntraTurn(original, ids(messages), smallBucket, candidate => HEADER_RE.test(textOf(candidate, 't0')))!;
  const limit = projectedSize(reference);
  const widerBucket = { windowTokens: 112000 } as ContextBudget;
  const result = compactIntraTurn(original, ids(messages), widerBucket, candidate => projectedSize(candidate) <= limit);
  assert.ok(result);
  assert.ok(projectedSize(result) <= limit);
  assert.equal(textOf(result, 't3'), duplicate, 'the first copy stays available to later identical results');
});

test('fitting preserves the newest unread tool batch when older results can make room', () => {
  const messages = [user('u', 'check'), ...step('old', 'read', 'old '.repeat(1800)), ...step('latest', 'read', 'new '.repeat(2200))];
  const output = compactIntraTurn(request(messages), ids(messages), budget, candidate => size(candidate) < 11_000);
  assert.match(textOf(output, 'old'), HEADER_RE);
  assert.equal(textOf(output, 'latest'), 'new '.repeat(2200));
});

test('stage 3 only compacts a skill_read output when that makes it smaller', () => {
  const messages = [user('u', 'go'), ...step('s1', 'skill_read', 'ok'), ...step('t1', 'read', 'data '.repeat(50))];
  const seen: string[] = [];
  const out = compactIntraTurn(request(messages), ids(messages), budget, candidate => { seen.push(textOf(candidate, 's1')); return false; });
  assert.equal(out, undefined);
  assert.ok(seen.length > 0 && seen.every(text => text === 'ok'));
});

test('a growing stage 2 turn rewrites assistant tool arguments by bucket, not on every request', () => {
  const window = { windowTokens: 30_000 } as unknown as ContextBudget;
  const fits = (candidate: ModelRequest) => size(candidate) < 20_000;
  const messages: Message[] = [user('u', 'go')];
  let previous: readonly Message[] | undefined;
  let saved: readonly IntraTurnCompaction[] = [];
  let rewrites = 0;
  let compactions = 0;
  for (let i = 0; i < 30; i++) {
    const id = `w${i}`;
    messages.push(
      { id: `${id}-call-msg`, role: 'assistant', content: [], toolCalls: [{ id: `${id}-call`, name: 'write_file', arguments: { content: `${i} `.repeat(450) } }] } as unknown as Message,
      result(id, 'ok'),
    );
    const req = request(replayIntraTurn(saved)(messages));
    const out = fits(req) ? req : compactIntraTurn(req, ids(messages), window, fits);
    assert.ok(out !== undefined);
    if (saved.length > 0 || out !== req) compactions += 1;
    if (previous !== undefined && previous.findIndex((m, idx) => JSON.stringify(m) !== JSON.stringify(out.messages[idx])) !== -1) rewrites += 1;
    previous = out.messages;
    saved = intraTurnPlan(previous, messages);
  }
  assert.ok(compactions >= 12, `stage 2 compaction must be active (got ${compactions})`);
  assert.ok(rewrites <= Math.ceil(compactions / 4), `stage 2 rewrote ${rewrites} times over ${compactions} calls`);
});

test('proactive compaction (aggressive=false) shrinks old key-facts stubs to headers so the floor stops rising; skill reads stay protected', () => {
  const big = (n: number) => Array.from({ length: 300 }, (_, i) => `line ${1000 + i} ERROR detail${n} .viper/tmp/f${i}.txt`).join('\n');
  const skill = step('s1', 'os__skill_read', `# SKILL 1\n${'rule '.repeat(500)}`);
  const outputs = Array.from({ length: 6 }, (_, i) => step(`t${i}`, 'os__python_execute', big(i))).flat();
  const messages = [user('u', 'go'), ...skill, ...outputs, call('end', 'noop')];
  const protectedIds = ids(messages);
  const raw = size(request(messages));
  const summariesOnly = compactIntraTurn(request(messages), protectedIds, budget, candidate => size(candidate) < raw, false)!;
  // Floor with every output at its bare header, plus slack well below the size of even two key-facts stubs:
  // key-facts stubs alone cannot reach this limit, only header-only stubs can.
  const headerFloor = size(request(messages.map(message => message.role === 'tool' && message.id.startsWith('t')
    ? result(message.id, `[Tool output compacted (${big(0).length} bytes omitted)]`) : message)));
  const limit = headerFloor + 300;
  const out = compactIntraTurn(request(messages), protectedIds, budget, candidate => size(candidate) < limit, false);
  assert.ok(out !== undefined, 'header-only stage must be reachable from the proactive path');
  assert.ok(size(out) < limit, 'the result fits the limit that key-facts stubs alone could not reach');
  // Oldest first, only as many as needed: the newest outputs may stay as key-facts stubs.
  assert.equal(textOf(out, 't0'), textOf(out, 't0').match(HEADER_RE)![0], 'oldest output shrinks to the bare header');
  assert.ok(textOf(out, 't0').length < textOf(summariesOnly, 't0').length, 'smaller than its key-facts stub');
  assert.match(textOf(out, 's1'), /^# SKILL 1/, 'skill read is not touched by the header-only stage');
  assert.deepEqual(compactIntraTurn(request(messages), protectedIds, budget, candidate => size(candidate) < limit, false), out, 'deterministic');
});
