import assert from 'node:assert/strict';
import test from 'node:test';
import { TOOL_SEARCH_NAME } from '../../../src/contracts/discovery/state.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { ModelToolDefinition } from '../../../src/contracts/models/gateway.js';
import { FakeAnthropic } from '../../support/anthropic/fake-api.js';
import { modelRequest, modelUser } from '../../support/anthropic/request.js';

const schema = { type: 'object', properties: {} };
const search: ModelToolDefinition = { name: TOOL_SEARCH_NAME, description: 'Search', inputSchema: schema };
const ask: ModelToolDefinition = { name: 'viper__ask_user', description: 'Ask', inputSchema: schema };
const read: ModelToolDefinition = { name: 'hub__sheet_read', description: 'Read', inputSchema: schema, onDemand: true };
const write: ModelToolDefinition = { name: 'hub__sheet_write', description: 'Write', inputSchema: schema, onDemand: true };
const settings = { effort: 'low', fallbacks: false, promptCache: { ttl: '5m' } } as const;

function searched(id: string, output: unknown): readonly Message[] {
  return [parseMessage({ id: `a-${id}`, role: 'assistant', content: [], toolCalls: [{ id, name: TOOL_SEARCH_NAME, arguments: { query: 'sheet' } }] }),
    parseMessage({ id: `t-${id}`, role: 'tool', toolCallId: id, outcome: 'success', content: [{ type: 'text', text: JSON.stringify(output) }] })];
}
const found = (...tools: readonly ModelToolDefinition[]) => ({ code: 'ok', matches: tools.map(tool => ({ name: tool.name })), loaded: [] });

async function sent(tools: readonly ModelToolDefinition[], messages: readonly Message[]) {
  const fake = new FakeAnthropic([{ blocks: [{ type: 'text', text: 'ok' }] }]);
  await fake.gateway(settings).generate(modelRequest([modelUser, ...messages], { tools }));
  const body = fake.bodies[0]!;
  return { tools: body['tools'] as { name: string; defer_loading?: boolean; cache_control?: unknown }[], messages: body['messages'] as { content: { content?: unknown }[] }[] };
}

test('a searched tool is deferred and loaded by its search result, so the cached tools stay the same bytes', async () => {
  const before = await sent([search, ask], []);
  const after = await sent([search, read, ask], searched('s1', found(read)));
  assert.deepEqual(after.tools.filter(tool => tool.defer_loading !== true), before.tools);
  assert.deepEqual(after.tools.filter(tool => tool.defer_loading === true).map(tool => tool.name), [read.name]);
  assert.deepEqual(after.messages.at(-1)?.content[0]?.content, [{ type: 'tool_reference', tool_name: read.name }]);
});

test('a later search adds only its new tools; the earlier result keeps its bytes', async () => {
  const first = await sent([search, read, ask], searched('s1', found(read)));
  const second = await sent([search, read, write, ask], [...searched('s1', found(read)), ...searched('s2', found(read, write))]);
  assert.deepEqual(second.messages[2]?.content[0]?.content, first.messages[2]?.content[0]?.content);
  assert.deepEqual(second.messages.at(-1)?.content[0]?.content, [{ type: 'tool_reference', tool_name: write.name }]);
});

test('the cache marker never lands on a deferred tool', async () => {
  const { tools } = await sent([search, read], searched('s1', found(read)));
  assert.deepEqual(tools.map(tool => [tool.defer_loading ?? false, tool.cache_control !== undefined]), [[false, true], [true, false]]);
});

test('tools nobody referenced, fixed tools and unusable results stay as they are', async () => {
  const direct = await sent([search, read], []);
  assert.equal(direct.tools.some(tool => tool.defer_loading === true), false);
  const { onDemand: _, ...pinned } = read;
  const fixed = await sent([search, pinned], searched('s1', found(read)));
  assert.equal(fixed.tools.some(tool => tool.defer_loading === true), false);
  assert.match(JSON.stringify(fixed.messages.at(-1)), /matches/);
  const none = await sent([search, read], searched('s1', { code: 'no_matches', matches: [] }));
  assert.equal(none.tools.some(tool => tool.defer_loading === true), false);
});
