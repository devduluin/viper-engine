import assert from 'node:assert/strict';
import test from 'node:test';
import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { PromptCacheKeepAlive, type CacheKeepAliveEvent } from '../../../src/adapters/models/anthropic/cache-keepalive.js';
import { AnthropicModelGateway } from '../../../src/adapters/models/anthropic/gateway.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { ModelUsage } from '../../../src/contracts/models/usage.js';
import { TestClock } from '../../support/agent/identity.js';
import { testScope } from '../../support/agent/setup.js';
import { FakeAnthropic, type FakeReply } from '../../support/anthropic/fake-api.js';

const MINUTE = 60_000;
const usage = (cacheReadTokens: number, cacheWriteTokens = 0) =>
  ({ source: 'provider', inputTokens: cacheReadTokens + cacheWriteTokens, outputTokens: 1, totalTokens: null, cacheReadTokens, cacheWriteTokens }) as unknown as ModelUsage;
const params = { model: 'claude-opus-5-5', max_tokens: 8_000, messages: [] } as unknown as BetaMessageStreamParams;
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function setup(reply: () => Promise<ModelUsage> = async () => usage(100_000), active: () => Promise<boolean> = async () => true) {
  const sent: BetaMessageStreamParams[] = [], events: CacheKeepAliveEvent[] = [], signals: AbortSignal[] = [];
  const keeper = new PromptCacheKeepAlive({ maxPings: 3, runActive: active, onPing: event => { events.push(event); } },
    (body, signal) => { sent.push(body); signals.push(signal); return reply(); });
  return { keeper, sent, events, signals };
}

test('a waiting run gets a one-token ping every four minutes, at most three', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { keeper, sent, events } = setup();
  keeper.arm('r', params, usage(100_000), 30_000);
  context.mock.timers.tick(3.5 * MINUTE - 1); await flush();
  assert.equal(sent.length, 0, 'the interval counts from the start of the last request');
  context.mock.timers.tick(1); await flush();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { ...params, max_tokens: 1 });
  for (let i = 0; i < 5; i++) { context.mock.timers.tick(4 * MINUTE); await flush(); }
  assert.equal(sent.length, 3);
  assert.deepEqual(events.map(event => event.ping), [1, 2, 3]);
  assert.equal(keeper.size, 0);
});

test('no ping after the run calls again, ends, or when its cached prefix is small', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const again = setup(), ended = setup(undefined, async () => false), broken = setup(undefined, async () => { throw new Error('db'); }), small = setup();
  again.keeper.arm('r', params, usage(100_000), 0);
  again.keeper.disarm('r');
  ended.keeper.arm('r', params, usage(100_000), 0);
  broken.keeper.arm('r', params, usage(100_000), 0);
  small.keeper.arm('r', params, usage(5_000), 0);
  context.mock.timers.tick(5 * MINUTE); await flush();
  for (const { keeper, sent } of [again, ended, broken, small]) { assert.equal(sent.length, 0); assert.equal(keeper.size, 0); }
});

test('a failed ping or one that had to rewrite the cache stops the watch', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = setup(async () => { throw new Error('429'); }), rewrote = setup(async () => usage(0, 100_000));
  for (const { keeper } of [failed, rewrote]) keeper.arm('r', params, usage(100_000), 0);
  for (let i = 0; i < 3; i++) { context.mock.timers.tick(4 * MINUTE); await flush(); }
  assert.deepEqual([failed.sent.length, rewrote.sent.length], [1, 1]);
  assert.deepEqual([failed.events[0]?.ok, rewrote.events[0]?.ok], [false, true]);
});

test('the next model call aborts a ping in flight', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { keeper, signals, events } = setup(() => new Promise(() => undefined));
  keeper.arm('r', params, usage(100_000), 0);
  context.mock.timers.tick(4 * MINUTE); await flush();
  assert.equal(signals[0]?.aborted, false);
  keeper.disarm('r');
  assert.equal(signals[0]?.aborted, true);
  assert.equal(events.length, 0);
});

const cached = { input: 4, output: 5, cacheRead: 50_000 };
const callTool: FakeReply = { blocks: [{ type: 'tool_use', id: 'toolu_1', name: 'wait', input: {} }], usage: cached };
const answer: FakeReply = { blocks: [{ type: 'text', text: 'done' }], usage: cached };

function gatewayWith(replies: readonly FakeReply[], ttl: '5m' | '1h' = '5m') {
  const fake = new FakeAnthropic(replies);
  const gateway = new AnthropicModelGateway({ api: fake.client.beta.messages, clock: new TestClock(Date.now()),
    settings: { effort: 'low', fallbacks: false, promptCache: { ttl } }, cacheKeepAlive: { maxPings: 1, runActive: async () => true, intervalMs: 20 } });
  const generate = () => gateway.generate({ scope: testScope(), conversationId: parseId('conversation', 'c'), runId: parseId('run', 'r'),
    stepId: parseId('step', 's'), modelCallId: parseId('model_call', 'm'), model: 'claude-opus-5-5', maxOutputTokens: 100,
    messages: [parseMessage({ id: 'u', role: 'user', content: [{ type: 'text', text: 'hi' }] })],
    tools: [{ name: 'wait', description: 'wait', inputSchema: { type: 'object', properties: {} } }] });
  return { fake, generate };
}
const pause = () => new Promise(resolve => { setTimeout(resolve, 120); });

test('gateway: tool calls start the watch and the ping repeats the request byte for byte except max_tokens', async () => {
  const { fake, generate } = gatewayWith([callTool, answer]);
  assert.equal((await generate()).ok, true);
  await pause();
  assert.equal(fake.bodies.length, 2);
  assert.deepEqual(fake.bodies[1], { ...fake.bodies[0], max_tokens: 1 });
});

test('gateway: a final answer and the 1h cache are never pinged', async () => {
  for (const { fake, generate } of [gatewayWith([answer]), gatewayWith([callTool], '1h')]) {
    assert.equal((await generate()).ok, true);
    await pause();
    assert.equal(fake.bodies.length, 1);
  }
});
