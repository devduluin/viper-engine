import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateContextText, estimateHistoryTokens } from '../../../src/agent/context/estimate.js';
import { isMedia, MEDIA_BYTE_ALLOWANCE, MEDIA_TOKEN_ALLOWANCE, measuredBytes } from '../../../src/agent/context/media.js';
import { measuredRequestBytes } from '../../../src/agent/context/metrics.js';
import type { ContentBlock } from '../../../src/contracts/messages/content.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { ModelRequest } from '../../../src/contracts/models/gateway.js';
import { estimateTextTokens } from '../../../src/shared/tokens/estimator.js';

// Reference = the original whole-request implementations (serialize everything, every call).
const projection = (block: ContentBlock) => (isMedia(block) ? { type: block.type } : block);
function referenceEstimate(request: ModelRequest) {
  const messages = request.messages.map(message => ({ ...message, content: message.content.map(projection) }));
  const text = JSON.stringify({ messages, tools: request.tools, responseSchema: request.responseSchema });
  const media = request.messages.reduce((count, message) => count + message.content.filter(isMedia).length, 0);
  return estimateTextTokens(text).tokens + media * MEDIA_TOKEN_ALLOWANCE;
}
function referenceHistory(messages: readonly Message[]) {
  const text = JSON.stringify(messages.map(message => ({ ...message, content: message.content.map(projection) })));
  return estimateTextTokens(text).tokens + messages.reduce((n, m) => n + m.content.filter(isMedia).length, 0) * MEDIA_TOKEN_ALLOWANCE;
}

const image = { type: 'image', source: { kind: 'inline', mediaType: 'image/png', encoding: 'base64', data: 'QUJDRA==' } };
const msg = (id: string, role: 'user' | 'assistant', ...blocks: unknown[]) => parseMessage({ id, role, content: blocks });
const text = (value: string) => ({ type: 'text', text: value });
const request = (messages: readonly Message[], extra: Partial<ModelRequest> = {}): ModelRequest =>
  ({ model: 'm', stepId: 's', maxOutputTokens: 100, tools: [], ...extra, messages }) as unknown as ModelRequest;

const CORPUS: readonly (readonly [string, readonly Message[]])[] = [
  ['latin', [msg('a', 'user', text('hello world, this is plain text.')), msg('b', 'assistant', text('answer (ok): 42!'))]],
  ['symbols flip the latin test', [msg('a', 'user', text('price $5 + tax < 10 | a=b ~ c ^ d'))]],
  ['non-latin', [msg('a', 'user', text('日本語のテキスト 你好 мир')), msg('b', 'assistant', text('emoji 😀😀 mix'))]],
  ['edge whitespace', [msg('a', 'user', text('  leading and trailing  ')), msg('b', 'assistant', text('\n\ttabs\u00a0nbsp\u2028ls\u3000ideographic ')), msg('c', 'user', text(' '))]],
  ['empty text and content', [msg('a', 'user', text('')), parseMessage({ id: 'b', role: 'tool', toolCallId: 'c0', outcome: 'success', content: [] }), msg('c', 'user', text('x'))]],
  ['media', [msg('a', 'user', text('look'), image, image), msg('b', 'assistant', text('seen'))]],
  ['json blocks', [msg('a', 'assistant', { type: 'json', data: { k: [1, 2, { z: 'a b' }], s: 'x\ny' } })]],
  ['tool calls', [parseMessage({ id: 't', role: 'assistant', content: [], toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'a b', n: 1 } }] }),
    parseMessage({ id: 'r', role: 'tool', toolCallId: 'c1', outcome: 'success', content: [text('result text\nline two')] })]],
  ['single message', [msg('a', 'user', text('one'))]],
  ['no messages', []],
];
const TOOLS = [{ name: 'lookup', description: 'Find things', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }];
const VARIANTS: readonly (readonly [string, Partial<ModelRequest>])[] = [
  ['no tools', {}], ['tools', { tools: TOOLS }],
  ['schema', { responseSchema: { type: 'object', properties: { a: { type: 'string' } } } }],
  ['tools and schema', { tools: TOOLS, responseSchema: { type: 'object' } }],
];

for (const [name, messages] of CORPUS) {
  for (const [variant, extra] of VARIANTS) {
    test(`request metrics match the whole-request reference: ${name} / ${variant}`, () => {
      const r = request(messages, extra);
      assert.equal(estimateContextText(r).tokens, referenceEstimate(r));
      assert.equal(measuredRequestBytes(r), measuredBytes(r));
      assert.equal(estimateContextText(r).hasUnpricedMedia, messages.some(m => m.content.some(isMedia)));
      // repeated calls (cache hits) stay identical
      assert.equal(estimateContextText(r).tokens, referenceEstimate(r));
      assert.equal(measuredRequestBytes(r), measuredBytes(r));
    });
  }
  test(`history estimate matches the reference: ${name}`, () => {
    assert.equal(estimateHistoryTokens(messages), referenceHistory(messages));
    assert.equal(estimateHistoryTokens(messages), referenceHistory(messages));
  });
}

test('media counts as a fixed byte allowance, wherever the source sits', () => {
  const r = request([msg('a', 'user', text('x'), image)]);
  assert.equal(measuredRequestBytes(r), measuredBytes(r));
  assert.ok(measuredRequestBytes(r) >= MEDIA_BYTE_ALLOWANCE);
});

test('sub-ranges and reorderings of the same message objects stay exact (shared cache)', () => {
  const all = CORPUS.flatMap(([, messages]) => messages);
  for (let from = 0; from < all.length; from += 3) {
    const r = request(all.slice(from, from + 5).reverse(), { tools: TOOLS });
    assert.equal(estimateContextText(r).tokens, referenceEstimate(r));
    assert.equal(measuredRequestBytes(r), measuredBytes(r));
  }
});

test('messages that are not frozen are never served stale after mutation', () => {
  const mutable = { id: 'm', role: 'user', content: [{ type: 'text', text: 'before' }] } as unknown as Message;
  const r = request([mutable]);
  const before = { tokens: estimateContextText(r).tokens, bytes: measuredRequestBytes(r) };
  (mutable.content as ContentBlock[]).push({ type: 'text', text: ' and a considerably longer text appended later on' });
  assert.equal(estimateContextText(r).tokens, referenceEstimate(r));
  assert.equal(measuredRequestBytes(r), measuredBytes(r));
  assert.ok(measuredRequestBytes(r) > before.bytes && estimateContextText(r).tokens > before.tokens);
});

test('parsing an already parsed message returns it; unparsed look-alikes are still validated', () => {
  const parsed = msg('a', 'user', text('hello'));
  assert.equal(parseMessage(parsed), parsed);
  assert.deepEqual(parseMessage(JSON.parse(JSON.stringify(parsed))), parsed);
  assert.notEqual(parseMessage(JSON.parse(JSON.stringify(parsed))), parsed);
  // frozen but never produced by the parser: must not skip validation
  assert.throws(() => parseMessage(Object.freeze({ id: 'x', role: 'user', content: Object.freeze([]) })), /needs content/);
  assert.throws(() => parseMessage(Object.freeze({ ...parsed, role: 'system', extra: 1 })), /Unexpected|key/i);
});

test('tools and response schema changes are never served stale', () => {
  const tools = [{ name: 'a', inputSchema: { type: 'object' } }];
  const r1 = request([msg('a', 'user', text('x'))], { tools });
  const first = estimateContextText(r1).tokens;
  const r2 = request([msg('a', 'user', text('x'))], { tools: [...tools, { name: 'b', description: 'another tool', inputSchema: { type: 'object' } }] });
  assert.equal(estimateContextText(r2).tokens, referenceEstimate(r2));
  assert.ok(estimateContextText(r2).tokens > first);
  assert.equal(measuredRequestBytes(r2), measuredBytes(r2));
});
