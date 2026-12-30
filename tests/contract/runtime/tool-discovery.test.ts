import assert from 'node:assert/strict';
import { ASK_USER } from '../../../src/agent/runtime/ask-user.js';
import { test } from 'node:test';
import { FakeAnthropic } from '../../support/anthropic/fake-api.js';
import { FakeOpenAI } from '../../support/openai/fake-api.js';
import { harness, run, runtimeTool, StubMcp, success } from '../../unit/runtime/harness.js';
import { TOOL_SEARCH_NAME } from '../../../src/contracts/discovery/state.js';

test('Anthropic SDK receives only search then loaded schemas with paired private tool results', async () => {
  const fake = new FakeAnthropic([
    { blocks: [{ type: 'tool_use', id: 'search', name: TOOL_SEARCH_NAME, input: { query: 'lookup' } }] },
    { blocks: [{ type: 'tool_use', id: 'actual', name: 'workin__lookup', input: { id: 'a' } }] },
    { blocks: [{ type: 'text', text: 'Done' }] },
  ]);
  const mcp = new StubMcp(() => success({ found: true }));
  const h = harness([], mcp, { input: { tools: [runtimeTool('workin__lookup'), runtimeTool('margin__journal')], toolDiscovery: { mode: 'on' } },
    deps: { model: fake.gateway() } });
  assert.equal((await run(h)).status, 'completed'); assert.equal(mcp.calls.length, 1);
  assert.deepEqual((fake.bodies[0]?.['tools'] as { name: string }[]).map(tool => tool.name), [TOOL_SEARCH_NAME, ASK_USER]);
  assert.deepEqual((fake.bodies[1]?.['tools'] as { name: string }[]).map(tool => tool.name), [TOOL_SEARCH_NAME, 'workin__lookup', ASK_USER]);
  assert.match(JSON.stringify(fake.bodies[1]?.['messages']), /tool_result/);
});

test('OpenAI Chat SDK uses normal typed functions after local discovery without Responses migration', async () => {
  const fake = new FakeOpenAI([
    { toolCalls: [{ id: 'search', name: TOOL_SEARCH_NAME, argumentFragments: ['{"query":"lookup"}'] }] },
    { toolCalls: [{ id: 'actual', name: 'workin__lookup', argumentFragments: ['{"id":"a"}'] }] },
    { text: ['Done'] },
  ]);
  const mcp = new StubMcp(() => success({ found: true }));
  const h = harness([], mcp, { input: { tools: [runtimeTool('workin__lookup'), runtimeTool('margin__journal')], toolDiscovery: { mode: 'on' } },
    deps: { model: fake.gateway() } });
  assert.equal((await run(h)).status, 'completed'); assert.equal(mcp.calls.length, 1);
  const names = (i: number) => (fake.bodies[i]?.['tools'] as { function: { name: string } }[]).map(tool => tool.function.name);
  assert.deepEqual(names(0), [TOOL_SEARCH_NAME, ASK_USER]); assert.deepEqual(names(1), [TOOL_SEARCH_NAME, 'workin__lookup', ASK_USER]);
  assert.match(JSON.stringify(fake.bodies[1]?.['messages']), /tool_call_id/);
});

test('Anthropic prompt cache marks the last pinned tool before newly discovered and native tools', async () => {
  const fake = new FakeAnthropic([
    { blocks: [{ type: 'tool_use', id: 'search', name: TOOL_SEARCH_NAME, input: { query: 'journal' } }] },
    { blocks: [{ type: 'tool_use', id: 'actual', name: 'margin__journal', input: {} }] },
    { blocks: [{ type: 'text', text: 'Done' }] },
  ]);
  const mcp = new StubMcp(() => success({ done: true }));
  const h = harness([], mcp, {
    input: { tools: [runtimeTool('workin__lookup'), runtimeTool('margin__journal')], toolDiscovery: { mode: 'on', pinned: ['workin__lookup'] } },
    deps: { model: fake.gateway({ effort: 'low', fallbacks: false, promptCache: { ttl: '5m' } }) },
  });
  assert.equal((await run(h)).status, 'completed');
  const first = fake.bodies[0]?.['tools'] as { name: string; cache_control?: unknown }[];
  const second = fake.bodies[1]?.['tools'] as { name: string; cache_control?: unknown }[];
  assert.deepEqual(first.map(tool => [tool.name, Boolean(tool.cache_control)]),
    [[TOOL_SEARCH_NAME, false], ['workin__lookup', true], [ASK_USER, false]]);
  assert.deepEqual(second.map(tool => [tool.name, Boolean(tool.cache_control)]),
    [[TOOL_SEARCH_NAME, false], ['workin__lookup', true], ['margin__journal', false], [ASK_USER, false]]);
  assert.equal(JSON.stringify(second.slice(0, 2)), JSON.stringify(first.slice(0, 2)));
});
