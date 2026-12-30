import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeSearchEligible } from '../../../src/adapters/models/anthropic/tool-search.js';
import { withCompactTools } from '../../../src/adapters/models/compact-gateway.js';
import { DISPATCH_TOOL_NAME } from '../../../src/adapters/models/openai/compact-tools.js';
import { TOOL_SEARCH_NAME } from '../../../src/contracts/discovery/state.js';
import { parseMessage, parseToolCall } from '../../../src/contracts/messages/parse-message.js';
import type { ModelGateway, ModelRequest, ModelToolDefinition } from '../../../src/contracts/models/gateway.js';
import { assertModelRequest } from '../../../src/contracts/models/request-validation.js';
import { modelRequest, modelUser } from '../../support/anthropic/request.js';

const tool = (name: string): ModelToolDefinition => ({ name, description: name, inputSchema: { type: 'object', properties: {} } });
const tools = [tool(TOOL_SEARCH_NAME), tool('os__grep'), ...Array.from({ length: 30 }, (_, index) => tool(`os__rare_${index}`))];
const usage = { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } as const;

/** An adapter that knows nothing about compact tools and answers with one call. */
function plain(args: unknown) {
  const seen: ModelRequest[] = [];
  const gateway: ModelGateway = {
    capabilities: { toolCalling: true, streaming: true, structuredOutput: true, contentTypes: ['text'] },
    generate: request => {
      assertModelRequest(request, gateway.capabilities, 0);
      seen.push(request);
      return Promise.resolve({ ok: true, usage, decision: { kind: 'tool_calls', content: [],
        calls: [parseToolCall({ id: 'c1', name: DISPATCH_TOOL_NAME, arguments: args })] } });
    },
  };
  return { gateway, seen };
}
const request = (messages: ModelRequest['messages'] = [modelUser], model = 'any-model') =>
  modelRequest(messages, { model, tools, stableToolCount: tools.length });

test('any adapter sends the short list, the engine gets the real call, and later calls only append', async () => {
  const { gateway, seen } = plain({ name: 'os__rare_4', arguments: { id: 1 } });
  const compact = withCompactTools(gateway, { eagerNames: ['grep'] });
  const result = await compact.generate(request());
  assert.ok(result.ok && result.decision.kind === 'tool_calls');
  assert.deepEqual(result.decision.calls.map(call => [call.name, call.arguments]), [['os__rare_4', { id: 1 }]]);
  await compact.generate(request([modelUser, parseMessage({ id: 'a1', role: 'assistant', content: [], toolCalls: result.decision.calls }),
    parseMessage({ id: 't1', role: 'tool', toolCallId: 'c1', outcome: 'success', content: [{ type: 'text', text: 'ok' }] })]));
  assert.deepEqual(seen[0]?.tools.map(item => item.name), [TOOL_SEARCH_NAME, 'os__grep', DISPATCH_TOOL_NAME]);
  assert.deepEqual(seen[1]?.tools, seen[0]?.tools);
  assert.deepEqual(seen[1]?.messages.slice(0, 1), seen[0]?.messages);
  assert.match(JSON.stringify(seen[1]?.messages[1]), /viper__call_tool/);
});

test('requests with native deferred tools pass unchanged; other Claude models get the short list', async () => {
  const { gateway, seen } = plain({ name: 'os__rare_4', arguments: {} });
  const compact = withCompactTools(gateway, { eagerNames: ['grep'] }, nativeSearchEligible);
  await compact.generate(request([modelUser], 'claude-sonnet-5-5'));
  await compact.generate(request([modelUser], 'claude-opus-5-5'));
  assert.deepEqual(seen.map(item => item.tools.length), [tools.length, 3]);
});

test('broken dispatcher arguments stay a dispatcher call, which the engine refuses so the model can correct itself', async () => {
  const answer = async (args: unknown) => {
    const result = await withCompactTools(plain(args).gateway, { eagerNames: ['grep'] }).generate(request());
    assert.ok(result.ok && result.decision.kind === 'tool_calls');
    return result.decision.calls[0];
  };
  for (const args of [{ name: 'os__rare_4', arguments: '{bad' }, { name: '  ', arguments: {} }, { name: 'os__rare_4', arguments: '{"x":1e999}' }]) {
    assert.equal((await answer(args))?.name, DISPATCH_TOOL_NAME);
  }
  for (const empty of ['', null]) assert.deepEqual((await answer({ name: 'os__rare_4', arguments: empty }))?.arguments, {});
});
