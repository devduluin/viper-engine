import assert from 'node:assert/strict';
import test from 'node:test';
import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { AnthropicModelGateway } from '../../../src/adapters/models/anthropic/gateway.js';
import type { AnthropicStream } from '../../../src/adapters/models/anthropic/gateway.js';
import { AssistantReplayCache, assistantKey, createAssistantKeyLookup } from '../../../src/adapters/models/anthropic/replay-cache.js';
import { toAnthropicParams, toMessages } from '../../../src/adapters/models/anthropic/to-request.js';
import { testScope } from '../../support/agent/setup.js';
import { FakeAnthropic } from '../../support/anthropic/fake-api.js';
import { modelRequest, modelUser } from '../../support/anthropic/request.js';

test('the next run of the same conversation replays thinking on an identical prefix, so the prompt cache stays valid', async () => {
  const thinking = { type: 'thinking' as const, thinking: 'EARLIER_RUN', signature: 'sig-1' };
  const fake = new FakeAnthropic([
    { blocks: [thinking, { type: 'text', text: 'Common answer' }] }, { blocks: [{ type: 'text', text: 'Done' }] },
  ]);
  const gateway = fake.gateway();
  assert.equal((await gateway.generate(modelRequest())).ok, true);
  const assistant = parseMessage({ id: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'Common answer' }] });
  const follow = parseMessage({ id: 'follow', role: 'user', content: [{ type: 'text', text: 'Continue' }] });
  assert.equal((await gateway.generate(modelRequest([modelUser, assistant, follow], { runId: parseId('run', 'next') }))).ok, true);
  assert.match(JSON.stringify(fake.bodies[1]), /EARLIER_RUN.*sig-1/);
});

test('thinking replay cannot cross actor, app, tenant, conversation, model, tools or history prefix', async () => {
  const variations = [
    { scope: testScope('other') }, { scope: testScope('actor-a', 'other') }, { scope: testScope('actor-a', 'app-a', 'tenant') },
    { conversationId: parseId('conversation', 'other') }, { model: 'claude-sonnet-5-5' },
    { tools: [{ name: 'other_tool', inputSchema: { type: 'object' } }] },
  ];
  for (const variant of [...variations, {}]) {
    const fake = new FakeAnthropic([
      { blocks: [{ type: 'thinking', thinking: 'PRIVATE_CONTEXT_A', signature: 'private-sig' }, { type: 'text', text: 'Common answer' }] },
      { blocks: [{ type: 'text', text: 'Done' }] },
    ]);
    const gateway = fake.gateway();
    assert.equal((await gateway.generate(modelRequest())).ok, true);
    const assistant = parseMessage({ id: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'Common answer' }] });
    const follow = parseMessage({ id: 'follow', role: 'user', content: [{ type: 'text', text: 'Continue' }] });
    const prefix = Object.keys(variant).length === 0 ? parseMessage({ ...modelUser, content: [{ type: 'text', text: 'Different prefix' }] }) : modelUser;
    assert.equal((await gateway.generate(modelRequest([prefix, assistant, follow], variant))).ok, true);
    assert.doesNotMatch(JSON.stringify(fake.bodies[1]), /PRIVATE_CONTEXT_A|private-sig/);
  }
});

test('replay is deeply immutable and bounded by aggregate bytes as well as entry count', () => {
  const cache = new AssistantReplayCache(10, 100);
  const blocks: BetaContentBlock[] = [{ type: 'thinking', thinking: 'a', signature: 's' }];
  cache.remember('a', blocks);
  blocks[0] = { type: 'thinking', thinking: 'changed', signature: 's' };
  assert.equal(cache.recall('a')?.[0]?.type, 'thinking');
  assert.equal(Object.isFrozen(cache.recall('a')?.[0]), true);
  cache.remember('b', [{ type: 'thinking', thinking: 'b', signature: 's' }]);
  assert.equal(cache.size, 1);
  assert.equal(cache.recall('a'), undefined);
  cache.remember('huge', [{ type: 'thinking', thinking: 'x'.repeat(1000), signature: 's' }]);
  assert.equal(cache.recall('huge'), undefined);
});

test('adapter deadline and abort bound streams even when headers arrived and the body never ends', async () => {
  for (const cancel of [false, true]) {
    let aborted = false;
    const stream: AnthropicStream = {
      async *[Symbol.asyncIterator]() { await new Promise(() => {}); },
      finalMessage: () => new Promise(() => {}), abort: () => { aborted = true; },
    };
    const gateway = new AnthropicModelGateway({ api: { stream: () => stream }, clock: { now: () => 1000 },
      settings: { effort: 'low', fallbacks: false }, requestTimeoutMs: 40 });
    const controller = new AbortController();
    if (cancel) setTimeout(() => controller.abort(), 10);
    const result = await gateway.generate(modelRequest(undefined, { deadlineAt: 1020 }), { signal: controller.signal });
    assert.ok(!result.ok);
    assert.equal(result.error.code, cancel ? 'cancelled' : 'timeout');
    assert.equal(aborted, true);
  }
});

test('provider-controlled error type and refusal category cannot escape through safe failure messages', async () => {
  const fake = new FakeAnthropic([
    { status: 400, errorType: 'PRIVATE_PROVIDER_TYPE' },
    { blocks: [], stopReason: 'refusal', stopDetails: { type: 'refusal', category: 'PRIVATE_CATEGORY', explanation: 'PRIVATE_EXPLANATION' } },
  ]);
  const gateway = fake.gateway();
  for (let index = 0; index < 2; index += 1) {
    const result = await gateway.generate(modelRequest());
    assert.ok(!result.ok);
    assert.doesNotMatch(result.error.message, /PRIVATE_|sensitive provider/);
  }
});

test('a stalled usage observer cannot keep a completed model call alive beyond its deadline', async () => {
  const fake = new FakeAnthropic([{ blocks: [{ type: 'text', text: 'Done' }] }]);
  const gateway = new AnthropicModelGateway({ api: fake.client.beta.messages, clock: { now: () => 1000 },
    settings: { effort: 'low', fallbacks: false }, requestTimeoutMs: 40 });
  const result = await gateway.generate(modelRequest(), { onEvent: event => {
    if (event.type === 'usage') return new Promise(() => {});
  } });
  assert.ok(!result.ok && result.error.code === 'timeout');
});

test('missing/unrecognized stop reason and unsafe provider usage are never executable', async () => {
  const fake = new FakeAnthropic([
    { blocks: [{ type: 'text', text: 'Partial reply' }], stopReason: 'unrecognized' },
    { blocks: [{ type: 'text', text: 'reply' }], usage: { input: Number.MAX_SAFE_INTEGER, output: 5 } },
  ]);
  for (let index = 0; index < 2; index += 1) assert.equal((await fake.gateway().generate(modelRequest())).ok, false);
});

test('batch replay key lookup matches assistantKey exactly and empty cache skips prefix hashing', () => {
  const messages = [modelUser];
  for (let i = 0; i < 6; i += 1) {
    messages.push(
      parseMessage({ id: `a-${i}`, role: 'assistant', content: [{ type: 'text', text: `step ${i}` }],
        toolCalls: [{ id: `c-${i}`, name: 'inv__lookup', arguments: { index: i, nested: { ok: true } } }] }),
      parseMessage({ id: `t-${i}`, role: 'tool', toolCallId: `c-${i}`, outcome: 'success', content: [{ type: 'json', data: { v: i } }] }),
    );
  }
  const req = modelRequest(messages, { responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } });
  const lookup = createAssistantKeyLookup(req);
  messages.forEach((msg, index) => {
    if (msg.role === 'assistant') assert.equal(lookup(index, msg), assistantKey(req, msg, messages.slice(0, index)));
  });

  const emptyCache = new AssistantReplayCache();
  let recallCalls = 0;
  emptyCache.recall = () => { recallCalls += 1; return undefined; };
  const settings = { effort: 'low' as const, fallbacks: false };
  const emptyParams = toAnthropicParams(req, settings, emptyCache);
  assert.equal(recallCalls, 0, 'empty replay cache does not compute or probe assistant turn hashes');

  const warmCache = new AssistantReplayCache();
  warmCache.remember('unrelated', [{ type: 'thinking', thinking: 'x', signature: 's' }]);
  assert.deepEqual(toMessages(req, emptyCache), toMessages(req, warmCache));
  assert.deepEqual(emptyParams, toAnthropicParams(req, settings, warmCache));
});

test('rolling replay key binds the whole ordered prefix, the request fields and the turn itself', () => {
  const turn = (i: number) => parseMessage({ id: `a-${i}`, role: 'assistant', content: [{ type: 'text', text: `step ${i}` }] });
  const user = (text: string) => parseMessage({ id: `u-${text}`, role: 'user', content: [{ type: 'text', text }] });
  const base = [modelUser, turn(0), user('one'), turn(1), user('two')];
  const key = (messages: typeof base, index = 3, overrides = {}) =>
    createAssistantKeyLookup(modelRequest(messages, overrides))(index, base[3] as never);
  const reference = key(base);
  assert.equal(reference, assistantKey(modelRequest(base), base[3] as never, base.slice(0, 3)));
  assert.notEqual(key([modelUser, turn(9), ...base.slice(2)]), reference, 'an earlier message changes later keys');
  assert.notEqual(key([modelUser, user('one'), turn(0), ...base.slice(3)]), reference, 'order of the prefix matters');
  assert.equal(key([...base.slice(0, 3), turn(7), user('later')]), reference, 'messages after the turn do not matter');
  assert.notEqual(key(base, 3, { model: 'other-model' }), reference, 'request fields are part of the key');
  assert.notEqual(createAssistantKeyLookup(modelRequest(base))(3, turn(2) as never), reference, 'the turn content is part of the key');
  const lookup = createAssistantKeyLookup(modelRequest(base));
  assert.equal(lookup(3, base[3] as never), lookup(3, base[3] as never), 'repeated and out-of-order lookups are stable');
  assert.equal(lookup(1, base[1] as never), assistantKey(modelRequest(base), base[1] as never, base.slice(0, 1)));
  assert.throws(() => lookup(base.length + 1, turn(0) as never), RangeError);
});
