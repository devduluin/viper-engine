import assert from 'node:assert/strict';
import test from 'node:test';
import type { BetaMessage, BetaMessageStreamParams, BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { AnthropicModelGateway } from '../../../src/adapters/models/anthropic/gateway.js';
import type { AnthropicToolSearchReplay } from '../../../src/adapters/models/anthropic/tool-search-replay.js';
import type { JsonObject } from '../../../src/contracts/messages/json.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import type { ModelRequest } from '../../../src/contracts/models/gateway.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { scopeFromAuthenticatedIdentity } from '../../../src/contracts/identity/scope.js';

const search = 'viper__search_tools';
const outline = 'os__os_code_outline';
const other = 'os__browser_fetch';
const tool = (name: string) => ({ name, inputSchema: { type: 'object' }, description: 'Synthetic example tool' });
const tools = [tool(search), tool('os__os_file_read'), tool(outline), tool(other),
  ...Array.from({ length: 32 }, (_, index) => tool(`os__fixture_${index}`))];
const user = parseMessage({ id: 'u', role: 'user', content: [{ type: 'text', text: '関数の宣言を調べてください。' }] });
const nativeBlocks = [
  { type: 'server_tool_use', id: 'srvtoolu_1', name: 'tool_search_tool_regex', input: { pattern: 'outline' } },
  { type: 'tool_search_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'tool_search_tool_search_result', tool_references: [
    { type: 'tool_reference', tool_name: outline }, { type: 'tool_reference', tool_name: other },
  ] } },
  { type: 'tool_use', id: 'toolu_1', name: outline, input: { path: 'fixture.ts' } },
];
Object.defineProperty(nativeBlocks[2]!, 'parsed_output', { value: null, enumerable: false });
const assistant = parseMessage({ id: 'a', role: 'assistant', content: [], toolCalls: [
  { id: 'toolu_1', name: outline, arguments: { path: 'fixture.ts' } },
] });
const result = parseMessage({ id: 't', role: 'tool', outcome: 'success', toolCallId: 'toolu_1',
  content: [{ type: 'text', text: '{"line":7}' }] });

function memory(): AnthropicToolSearchReplay {
  const rows = new Map<string, readonly JsonObject[]>();
  return {
    async save(key, blocks) { rows.set(key, JSON.parse(JSON.stringify(blocks)) as readonly JsonObject[]); },
    async loadMany(keys) { return new Map(keys.flatMap(key => rows.has(key) ? [[key, rows.get(key)] as const] : [])); },
  };
}

function request(messages: readonly Message[], overrides?: Partial<ModelRequest>): ModelRequest {
  return { scope: scopeFromAuthenticatedIdentity({ actorId: parseId('actor', 'actor'), appId: parseId('app', 'host') }),
    conversationId: parseId('conversation', 'c'), runId: parseId('run', 'r'), stepId: parseId('step', 's'),
    modelCallId: parseId('model_call', 'm'), model: 'claude-sonnet-5-5',
    maxOutputTokens: 500, stableToolCount: tools.length, tools, messages, ...overrides };
}

function gateway(replay: AnthropicToolSearchReplay, response: unknown[] = [{ type: 'text', text: 'done' }]) {
  const sent: BetaMessageStreamParams[] = [];
  const model = new AnthropicModelGateway({
    clock: { now: Date.now }, settings: { fallbacks: false, effort: 'low', promptCache: { ttl: '5m' } },
    toolSearch: { replay, eagerNames: ['os__os_file_read'] },
    api: { stream(params) {
      sent.push(params);
      const stop_reason = response.some(block => (block as { type: string }).type === 'tool_use') ? 'tool_use' : 'end_turn';
      const usage = { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      const message = { content: response, stop_reason, usage } as unknown as BetaMessage;
      return { async *[Symbol.asyncIterator]() {}, async finalMessage() { return message; }, abort() {} };
    } },
  });
  return { model, sent };
}

function named(params: BetaMessageStreamParams, name: string): BetaTool | undefined {
  return params.tools?.find((item): item is BetaTool => 'input_schema' in item && item.name === name);
}

for (const model of ['claude-sonnet-5-5', 'claude-haiku-5-5']) {
  test(`${model} defers large catalogs and replays native results across a new gateway and run`, async () => {
    const store = memory();
    const first = gateway(store, nativeBlocks);
    const decision = await first.model.generate(request([user], { model }));
    assert.ok(decision.ok && decision.decision.kind === 'tool_calls');
    assert.equal(decision.decision.calls.length, 1);
    assert.ok(first.sent[0]!.tools?.some(tool => tool.type === 'tool_search_tool_regex_20251119'));
    const deferred = named(first.sent[0]!, outline);
    assert.equal(deferred?.defer_loading, true);
    assert.equal(deferred?.cache_control, undefined);
    const restored = gateway(store);
    assert.ok((await restored.model.generate(request([user, assistant, result], { model, runId: parseId('run', 'next') }))).ok);
    assert.deepEqual(restored.sent[0]!.messages[1]?.content, nativeBlocks);
    assert.equal(named(restored.sent[0]!, outline)?.defer_loading, true);
  });
}

test('a removed reference and a different authenticated actor cannot recover native replay', async () => {
  const store = memory(), first = gateway(store, nativeBlocks);
  await first.model.generate(request([user]));
  const versions = [{ tools: tools.filter(item => item.name !== other), stableToolCount: tools.length - 1 },
    { scope: scopeFromAuthenticatedIdentity({ actorId: parseId('actor', 'different'), appId: parseId('app', 'host') }) }];
  for (const version of versions) {
    const restored = gateway(store);
    await restored.model.generate(request([user, assistant, result], version));
    assert.doesNotMatch(JSON.stringify(restored.sent[0]!.messages), /server_tool_use|tool_search_tool_result/);
    assert.notEqual(named(restored.sent[0]!, outline)?.defer_loading, true,
      'only the previously used authorized tool is made eager');
    assert.equal(named(restored.sent[0]!, 'os__fixture_0')?.defer_loading, true);
  }
});

test('the multilingual local search result can reference only currently available deferred tools', async () => {
  const firstSearch = parseMessage({ id: 's', role: 'assistant', content: [], toolCalls: [
    { id: 'toolu_search', name: search, arguments: { query: '見出し', alternatives: ['outline'] } },
  ] });
  const found = parseMessage({ id: 'sr', role: 'tool', outcome: 'success', toolCallId: 'toolu_search',
    content: [{ type: 'text', text: JSON.stringify({ code: 'ok', matches: [{ name: outline }, { name: 'os__foreign' }] }) }] });
  const { model, sent } = gateway(memory());
  await model.generate(request([user, firstSearch, found]));
  assert.deepEqual(sent[0]!.messages.at(-1)?.content, [{
    type: 'tool_result', tool_use_id: 'toolu_search', is_error: false, content: [{ type: 'tool_reference', tool_name: outline }],
  }]);
});

test('small catalogs and other models keep standard tool calling', async () => {
  const { model, sent } = gateway(memory());
  await model.generate(request([user], { model: 'claude-haiku-5-5', tools: tools.slice(0, 3), stableToolCount: 3 }));
  await model.generate(request([user], { model: 'claude-opus-5-5' }));
  assert.ok(sent.every(params => params.tools?.every(tool => 'input_schema' in tool && tool.defer_loading !== true)));
});
