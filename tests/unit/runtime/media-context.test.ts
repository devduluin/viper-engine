import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContentBlock } from '../../../src/contracts/messages/content.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { MAX_INLINE_MEDIA, MAX_MEDIA_AGE_MESSAGES, MAX_MEDIA_BYTES, MAX_UNSEEN_MEDIA, MAX_UNSEEN_TAIL_MESSAGES, MEDIA_BYTE_ALLOWANCE, measuredBytes, projectMedia } from '../../../src/agent/context/media.js';

// PLAN 12.4: screenshots reach the model natively, bounded, and never fail a conversation on a text-only model.
const image = (data: string): ContentBlock => ({ type: 'image', source: { kind: 'inline', mediaType: 'image/png', encoding: 'base64', data } });
const user = (id: string, content: ContentBlock[]) => ({ id, role: 'user', content }) as unknown as Message;
const assistant = (id: string) => ({ id, role: 'assistant', content: [{ type: 'text', text: 'ok' }] }) as unknown as Message;
const tool = (id: string, callId: string, content: ContentBlock[]) => ({ id, role: 'tool', toolCallId: callId, outcome: 'success', content }) as unknown as Message;
const texts = (messages: readonly Message[]) => messages.flatMap(message => message.content).map(block => block.type === 'image' ? `img:${block.source.kind === 'inline' ? block.source.data : ''}` : block.type === 'text' ? block.text.slice(0, 22) : block.type);

test('only the most recent images stay inline; older ones become a strict no-claim note, canonical messages are untouched', () => {
  const history = [
    user('m0', [image('zero')]),
    user('m1', [image('a'), { type: 'text', text: 'first' }]),
    user('m2', [image('b')]),
    assistant('seen'),
    user('m3', [image('c'), image('d')]),
  ];
  const projected = projectMedia(history, ['text', 'image', 'json']);
  assert.equal(MAX_INLINE_MEDIA, 4);
  assert.deepEqual(texts(projected), ['[Image omitted from co', 'img:a', 'first', 'img:b', 'ok', 'img:c', 'img:d']);
  assert.match((projected[0]!.content[0] as { text: string }).text, /Do NOT describe or claim visual contents/);
  assert.equal(history[0]!.content[0]!.type, 'image', 'input is not mutated');
  assert.equal(projectMedia([user('t', [{ type: 'text', text: 'x' }])], ['text'])[0]!.content[0]!.type, 'text');
});

test('all images in an unread parallel tool batch reach the model together up to MAX_UNSEEN_MEDIA, then fall back to MAX_INLINE_MEDIA', () => {
  const batch = [
    assistant('a1'),
    tool('t1', 'c1', [image('p1')]),
    tool('t2', 'c2', [image('p2')]),
    tool('t3', 'c3', [image('p3')]),
    tool('t4', 'c4', [image('p4')]),
    tool('t5', 'c5', [image('p5')]),
    tool('t6', 'c6', [image('p6')]),
  ];
  assert.equal(MAX_UNSEEN_MEDIA, 8);
  assert.deepEqual(texts(projectMedia(batch, ['text', 'image', 'json'])), ['ok', 'img:p1', 'img:p2', 'img:p3', 'img:p4', 'img:p5', 'img:p6']);
  const nextTurn = [...batch, assistant('a2'), tool('t7', 'c7', [{ type: 'text', text: 'done' }])];
  assert.deepEqual(
    texts(projectMedia(nextTurn, ['text', 'image', 'json'])),
    ['ok', '[Image omitted from co', '[Image omitted from co', 'img:p3', 'img:p4', 'img:p5', 'img:p6', 'ok', 'done'],
  );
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
  const old = [user('old', [image('x')]), assistant('seen'), ...filler(MAX_MEDIA_AGE_MESSAGES - 1)];
  assert.deepEqual(texts(projectMedia(old, ['text', 'image'])).slice(0, 1), ['[Image omitted from co'], 'an image older than the age limit is a note even when it is the newest one');
  const before = [user('a', [image('a')]), ...filler(2), user('b', [image('b')]), assistant('seen'), ...filler(MAX_MEDIA_AGE_MESSAGES + 2)];
  const after = [...before, user('c', [image('c')]), user('d', [image('d')])];
  const p0 = projectMedia(before, ['text', 'image']), p1 = projectMedia(after, ['text', 'image']);
  const stable = before.length - MAX_MEDIA_AGE_MESSAGES;
  assert.deepEqual(p1.slice(0, stable), p0.slice(0, stable), 'everything older than the age window is identical before and after new images');
  assert.deepEqual(texts(p1).slice(-2), ['img:c', 'img:d']);
});

test('a steering user message after an unread tool batch keeps the whole batch unseen (everything after the last assistant)', () => {
  const batch = [assistant('a1'), ...[1, 2, 3, 4, 5, 6].map(i => tool(`t${i}`, `c${i}`, [image(`p${i}`)]))];
  const steered = projectMedia([...batch, user('steer', [{ type: 'text', text: 'steer msg' }])], ['text', 'image']);
  assert.deepEqual(texts(steered), ['ok', 'img:p1', 'img:p2', 'img:p3', 'img:p4', 'img:p5', 'img:p6', 'steer msg']);
});

test('the unseen window is bounded, so a huge batch cannot stretch inline media far back (deterministic cache transitions)', () => {
  assert.equal(MAX_UNSEEN_TAIL_MESSAGES, 10);
  const textResults = Array.from({ length: 9 }, (_, i) => tool(`x${i}`, `cx${i}`, [{ type: 'text', text: `r${i}` }]));
  const batch = [assistant('a1'), tool('t1', 'c1', [image('p1')]), tool('t2', 'c2', [image('p2')]), tool('t3', 'c3', [image('p3')]), ...textResults];
  const projected = texts(projectMedia(batch, ['text', 'image']));
  assert.deepEqual(projected.slice(0, 4), ['ok', '[Image omitted from co', '[Image omitted from co', 'img:p3']);
  assert.deepEqual(projectMedia(batch, ['text', 'image']), projectMedia(batch, ['text', 'image']));
});
