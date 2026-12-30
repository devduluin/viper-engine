import assert from 'node:assert/strict';
import test from 'node:test';
import { ReasoningReplayCache } from '../../../src/adapters/models/openai/reasoning-replay.js';
import { createOpenAIModelGateway } from '../../../src/bootstrap/openai-model.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { ModelRequest } from '../../../src/contracts/models/gateway.js';
import { modelRequest, modelUser } from '../../support/anthropic/request.js';
import { chatStreamBody, FakeOpenAI } from '../../support/openai/fake-api.js';

const call = { id: 'call-1', name: 'grep', arguments: { b: 1, a: 'x' } };
const turn = { reasoning: ['first ', 'second'], toolCalls: [{ id: 'call-1', name: 'grep', argumentFragments: ['{"b":1,', '"a":"x"}'] }] };
const tools: ModelRequest['tools'] = [{ name: 'grep', description: 'search', inputSchema: { type: 'object' } }];
const history: readonly Message[] = [modelUser,
  parseMessage({ id: 'assistant', role: 'assistant', content: [], toolCalls: [call] }),
  parseMessage({ id: 'tool', role: 'tool', toolCallId: 'call-1', outcome: 'success', content: [{ type: 'text', text: 'no match' }] })];

function assistantOf(body: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return (body?.['messages'] as Record<string, unknown>[] | undefined)?.find(message => message['role'] === 'assistant');
}

test('the whole streamed reasoning returns with the tool-calling turn it belongs to', async () => {
  for (const onEvent of [undefined, () => undefined]) {
    const fake = new FakeOpenAI([turn, { text: ['done'] }]);
    const gateway = fake.gateway({ replayReasoning: true });
    const options = onEvent === undefined ? {} : { onEvent };
    assert.ok((await gateway.generate(modelRequest(undefined, { tools }), options)).ok);
    assert.ok((await gateway.generate(modelRequest(history, { tools }), options)).ok);
    assert.equal(assistantOf(fake.bodies[1])?.['reasoning_content'], 'first second');
  }
});

test('reasoning stays out of other conversations and of endpoints that did not opt in', async () => {
  const fake = new FakeOpenAI([turn, { text: ['done'] }]);
  const gateway = fake.gateway({ replayReasoning: true });
  await gateway.generate(modelRequest(undefined, { tools }));
  assert.ok((await gateway.generate(modelRequest(history, { tools, conversationId: parseId('conversation', 'other') }))).ok);
  assert.equal('reasoning_content' in (assistantOf(fake.bodies[1]) ?? {}), false);

  const plain = new FakeOpenAI([turn, { text: ['done'] }]);
  const standard = plain.gateway();
  await standard.generate(modelRequest(undefined, { tools }));
  await standard.generate(modelRequest(history, { tools }));
  assert.equal('reasoning_content' in (assistantOf(plain.bodies[1]) ?? {}), false);
});

test('the reasoning cache is bounded by entries and by characters', () => {
  const request = modelRequest();
  const turnOf = (id: string) => ({ toolCalls: [{ ...call, id: parseId('tool_call', id) }] });
  const byCount = new ReasoningReplayCache(2);
  for (const id of ['a', 'b', 'c']) byCount.remember(request, turnOf(id), id);
  assert.deepEqual(['a', 'b', 'c'].map(id => byCount.recall(request, turnOf(id))), [undefined, 'b', 'c']);
  const bySize = new ReasoningReplayCache(10, 5);
  bySize.remember(request, turnOf('a'), 'aaa');
  bySize.remember(request, turnOf('a'), 'aaaa');
  assert.equal(bySize.recall(request, turnOf('a')), 'aaaa');
  bySize.remember(request, turnOf('b'), 'bbb');
  bySize.remember(request, turnOf('c'), 'cccccc');
  assert.deepEqual(['a', 'b', 'c'].map(id => bySize.recall(request, turnOf(id))), [undefined, 'bbb', undefined]);
  assert.equal(bySize.size, 1);
});

test('the chosen effort reaches every DashScope chat model and a failed lookup sends none', async () => {
  const original = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(chatStreamBody({ text: ['ok'] }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const clock = { now: () => Date.now() };
    const config = { provider: 'openai', apiKey: 'fixture', model: 'deepseek-v4.1-flash', maxRetries: 0,
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' } as const;
    const request = modelRequest(undefined, { model: config.model });
    const high = async () => 'high' as const;
    await createOpenAIModelGateway({ ...config, compatibility: 'qwen' }, clock, high).generate(request);
    await createOpenAIModelGateway({ ...config, compatibility: 'qwen' }, clock, async () => { throw new Error('database unavailable'); }).generate(request);
    await createOpenAIModelGateway({ ...config, compatibility: 'ollama' }, clock, high).generate(request);
    for (const effort of ['medium', 'high'] as const) {
      await createOpenAIModelGateway({ ...config, model: 'glm-5.4', compatibility: 'qwen' }, clock, async () => effort).generate({ ...request, model: 'glm-5.4' });
    }
    assert.deepEqual(bodies.map(body => body['reasoning_effort']), ['high', undefined, undefined, undefined, 'high']);
    assert.equal(bodies[0]?.['enable_thinking'], undefined);
  } finally {
    globalThis.fetch = original;
  }
});
