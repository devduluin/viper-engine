import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageCache } from '../../src/adapters/persistence/sqlite/message-cache.js';
import { parseMessage } from '../../src/contracts/messages/parse-message.js';

const stored = (id: string) => ({ message: parseMessage({ id, role: 'user', content: [{ type: 'text', text: id }] }), position: 1, createdAt: 1 });

test('the message cache is bounded and drops the least recently used message', () => {
  const cache = new MessageCache(10);
  for (const id of ['m-1', 'm-2']) cache.add(stored(id), 5);
  assert.ok(cache.get('m-1'));
  cache.add(stored('m-3'), 5);
  assert.equal(cache.get('m-2'), undefined);
  assert.ok(cache.get('m-1')); assert.ok(cache.get('m-3'));
  cache.add(stored('m-big'), 11);
  assert.equal(cache.get('m-big'), undefined); assert.equal(cache.size, 2);
});
