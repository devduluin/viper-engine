import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContentBlock } from '../../../src/contracts/messages/content.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { MAX_INLINE_MEDIA, MAX_MEDIA_AGE_MESSAGES, MAX_MEDIA_BYTES, MEDIA_BYTE_ALLOWANCE, measuredBytes, projectMedia } from '../../../src/agent/context/media.js';

// PLAN 12.4: screenshots reach the model natively, bounded, and never fail a conversation on a text-only model.
const image = (data: string): ContentBlock => ({ type: 'image', source: { kind: 'inline', mediaType: 'image/png', encoding: 'base64', data } });
const user = (id: string, content: ContentBlock[]) => ({ id, role: 'user', content }) as unknown as Message;
const texts = (messages: readonly Message[]) => messages.flatMap(message => message.content).map(block => block.type === 'image' ? `img:${block.source.kind === 'inline' ? block.source.data : ''}` : block.type === 'text' ? block.text.slice(0, 22) : block.type);

test('only the most recent images stay inline; older ones become a note, canonical messages are untouched', () => {
  const history = [user('m1', [image('a'), { type: 'text', text: 'first' }]), user('m2', [image('b')]), user('m3', [image('c'), image('d')])];
  const projected = projectMedia(history, ['text', 'image', 'json']);
  assert.equal(MAX_INLINE_MEDIA, 2);
  assert.deepEqual(texts(projected), ['[Image omitted from co', 'first', '[Image omitted from co', 'img:c', 'img:d']);
  assert.equal(history[0]!.content[0]!.type, 'image', 'input is not mutated');
  assert.equal(projectMedia([user('t', [{ type: 'text', text: 'x' }])], ['text'])[0]!.content[0]!.type, 'text');
});

test('a model without image input gets a note instead of a failed step', () => {
  const projected = projectMedia([user('m1', [image('a')])], ['text', 'json']);
  assert.match(texts(projected)[0]!, /^\[Image omitted: the cu/);
  const huge = projectMedia([user('m1', [image('x'.repeat(MAX_MEDIA_BYTES + 1))])], ['text', 'image']);
  assert.match(texts(huge)[0]!, /^\[Image omitted: larger/, 'an oversized image is never sent');
});

test('request size counts each image as a fixed allowance, not its base64 payload', () => {
  const big = 'x'.repeat(2_000_000);
  const bytes = measuredBytes({ messages: [user('m1', [image(big)])] });
  assert.ok(bytes < 10_000 && bytes > MEDIA_BYTE_ALLOWANCE, `measured ${bytes}`);
});

test('media is inline only in the last messages, so a new image never rewrites a message far back (prompt cache)', () => {
  const filler = (n: number) => Array.from({ length: n }, (_, i) => user(`f${i}`, [{ type: 'text', text: `t${i}` }]));
  const old = [user('old', [image('x')]), ...filler(MAX_MEDIA_AGE_MESSAGES)];
  assert.deepEqual(texts(projectMedia(old, ['text', 'image'])).slice(0, 1), ['[Image omitted from co'], 'an image older than the age limit is a note even when it is the newest one');
  const before = [user('a', [image('a')]), ...filler(2), user('b', [image('b')]), ...filler(MAX_MEDIA_AGE_MESSAGES + 3)];
  const after = [...before, user('c', [image('c')]), user('d', [image('d')])];
  const p0 = projectMedia(before, ['text', 'image']), p1 = projectMedia(after, ['text', 'image']);
  const stable = before.length - MAX_MEDIA_AGE_MESSAGES;
  assert.deepEqual(p1.slice(0, stable), p0.slice(0, stable), 'everything older than the age window is identical before and after new images');
  assert.deepEqual(texts(p1).slice(-2), ['img:c', 'img:d']);
});
