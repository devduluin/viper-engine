import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PrefixMemo } from '../../../src/agent/context/prefix-memo.js';
import { summarizedPrefix } from '../../../src/agent/context/summary.js';
import { clipUtf8, utf8Bytes } from '../../../src/agent/context/summary-text.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { contextInput, policy } from '../../support/context/history.js';

const make = (id: string, text: string) => parseMessage({ id, role: 'user', content: [{ type: 'text', text }] });

test('a prefix result is reused only for the same key and the very same parsed messages', () => {
  const memo = new PrefixMemo<number>(); let runs = 0; const compute = () => ++runs;
  const a = make('m-a', 'a'); const b = make('m-b', 'b');
  assert.equal(memo.get([a, b], 'k', compute), 1);
  assert.equal(memo.get([a, b], 'k', compute), 1);
  assert.equal(memo.get([a, b], 'other', compute), 2);
  assert.equal(memo.get([b], 'k', compute), 3);
  assert.equal(memo.get([make('m-a', 'changed'), b], 'k', compute), 4);
  const loose = { id: 'm-c', role: 'user', content: [] } as unknown as Message;
  assert.equal(memo.get([loose], 'k', compute), 5);
  assert.equal(memo.get([loose], 'k', compute), 6);
});

test('a remembered summary equals a fresh one and still refuses an identity collision', () => {
  const input = contextInput(); const prefix = input.history.messages.slice(0, 2).map(parseMessage);
  const first = summarizedPrefix(input, prefix, policy.maxSummaryBytes, 2);
  const copies = prefix.map(message => parseMessage(JSON.parse(JSON.stringify(message))));
  assert.deepEqual(summarizedPrefix(input, copies, policy.maxSummaryBytes, 2), first);
  assert.equal(summarizedPrefix(input, prefix, policy.maxSummaryBytes, 2), first);
  assert.notEqual(summarizedPrefix({ ...input, conversationId: 'conversation-other' as never }, prefix, policy.maxSummaryBytes, 2).digest, first.digest);
  const colliding = { ...input, history: { ...input.history, messages: [...prefix, make(first.message.id, 'x')] } };
  assert.throws(() => summarizedPrefix(colliding, prefix, policy.maxSummaryBytes, 2), /identity collision/);
});

test('clipping by UTF-8 bytes matches encoding every code point', () => {
  const reference = (text: string, maximum: number) => {
    let result = ''; let size = 0;
    for (const point of text) { const bytes = utf8Bytes(point); if (size + bytes > maximum) break; result += point; size += bytes; }
    return result;
  };
  for (const text of ['', 'plain ascii', 'é߿ࠀ中文', '👩‍💻 mix é 😀', 'lone \ud800 and \udc00 end\ud83d']) {
    for (let maximum = 0; maximum <= utf8Bytes(text) + 2; maximum++) assert.equal(clipUtf8(text, maximum), reference(text, maximum));
  }
});
