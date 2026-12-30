import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenAIModelGateway } from '../../../src/adapters/models/openai/gateway.js';
import { createOpenAIModelGateway, qwenFlashThinking } from '../../../src/bootstrap/openai-model.js';
import { modelRequest } from '../../support/anthropic/request.js';
import { chatStreamBody, FakeOpenAI } from '../../support/openai/fake-api.js';

test('Qwen run modes reach the streaming request without changing other model settings', async () => {
  const fake = new FakeOpenAI([{ text: ['ok'] }, { text: ['ok'] }, { text: ['ok'] }, { text: ['ok'] }]);
  let effort: 'low' | 'medium' | 'high' | undefined;
  const gateway = new OpenAIModelGateway({
    api: fake.client.chat.completions, clock: { now: () => Date.now() }, settings: {},
    resolveSettings: async () => effort === undefined ? {} : { thinking: qwenFlashThinking(effort) },
  });
  for (effort of ['low', 'medium', 'high', undefined] as const) {
    const result = await gateway.generate(modelRequest(undefined, { model: 'qwen3.7-flash' }));
    assert.ok(result.ok);
  }
  assert.deepEqual(fake.bodies.map(body => [body.enable_thinking, body.thinking_budget]),
    [[false, undefined], [true, 1024], [true, 4096], [undefined, undefined]]);
});

test('configured Qwen gateway looks up the current run and leaves other endpoints unchanged', async () => {
  const original = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(chatStreamBody({ text: ['ok'] }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const base = { provider: 'openai', apiKey: 'fixture', model: 'qwen3.7-flash', maxRetries: 0 } as const;
    const clock = { now: () => Date.now() };
    const seen: string[] = [];
    const lookup = async (runId: string) => { seen.push(runId); return 'medium' as const; };
    const qwen = createOpenAIModelGateway({ ...base, baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/' }, clock, lookup);
    const other = createOpenAIModelGateway({ ...base, baseUrl: 'https://example.test/v1/' }, clock, lookup);
    const request = modelRequest(undefined, { model: 'qwen3.7-flash' });
    assert.ok((await qwen.generate(request)).ok);
    assert.ok((await other.generate(request)).ok);
    assert.deepEqual(seen, [request.runId]);
    assert.deepEqual(bodies.map(body => [body.enable_thinking, body.thinking_budget]), [[true, 1024], [undefined, undefined]]);
    assert.equal(bodies[0]?.max_tokens, request.maxOutputTokens);
    assert.equal(bodies[0]?.max_completion_tokens, undefined);
    const failing = createOpenAIModelGateway({ ...base, baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/' }, clock,
      async () => { throw new Error('database unavailable'); });
    assert.ok((await failing.generate(request)).ok);
    assert.deepEqual([bodies[2]?.enable_thinking, bodies[2]?.thinking_budget], [undefined, undefined]);
  } finally {
    globalThis.fetch = original;
  }
});
