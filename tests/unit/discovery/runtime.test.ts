import assert from 'node:assert/strict';
import { ASK_USER } from '../../../src/agent/runtime/ask-user.js';
import { test } from 'node:test';
import { harness, run, callsOf, finalText, runtimeTool, StubMcp, success } from '../runtime/harness.js';
import { TOOL_SEARCH_NAME } from '../../../src/contracts/discovery/state.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { testContext } from '../../support/agent/setup.js';

test('search loads selected schemas without MCP dispatch or canonical history pollution', async () => {
  const mcp = new StubMcp(() => success({ done: true }));
  const h = harness([callsOf(['search-1', TOOL_SEARCH_NAME, { query: 'journal' }]),
    callsOf(['write-1', 'margin__journal', { amount: 7 }]), finalText('Done')], mcp,
  { input: { tools: [runtimeTool('margin__journal'), runtimeTool('workin__payroll')], toolDiscovery: { mode: 'on' } } });
  const result = await run(h);
  assert.equal(result.status, 'completed'); assert.equal(result.modelCalls, 3);
  assert.equal(mcp.calls.length, 1); assert.equal(result.budget.toolCalls, 1);
  assert.deepEqual(h.model.requests[0]?.tools.map(tool => tool.name), [TOOL_SEARCH_NAME, ASK_USER]);
  assert.deepEqual(h.model.requests[1]?.tools.map(tool => tool.name), [TOOL_SEARCH_NAME, 'margin__journal', ASK_USER]);
  assert.ok(h.model.requests[1]?.messages.some(message => message.role === 'tool' && message.toolCallId === 'search-1'));
  assert.ok(!result.messages.some(message => message.role === 'tool' && message.toolCallId === 'search-1'));
  assert.ok(h.events.some(event => event.type === 'tools_discovered'));
});
test('a direct call to an authorized tool not yet loaded loads and runs it; unknown names stay rejected', async () => {
  const mcp = new StubMcp(() => success({}));
  const h = harness([callsOf(['direct', 'save']), finalText('End')], mcp, { input: { toolDiscovery: { mode: 'on' } } });
  const result = await run(h);
  assert.deepEqual(mcp.calls.map(call => call.toolCallId), ['direct']);
  assert.equal(result.toolCalls[0]?.status, 'succeeded');
  assert.deepEqual(h.model.requests[1]?.tools.map(tool => tool.name), [TOOL_SEARCH_NAME, 'save', ASK_USER], 'its schema is offered from the next step');
  const unknown = new StubMcp(() => success({}));
  const missing = harness([callsOf(['ghost', 'not_a_tool']), finalText('End')], unknown, { input: { toolDiscovery: { mode: 'on' } } });
  const refused = await run(missing);
  assert.equal(unknown.calls.length, 0);
  assert.equal(refused.toolCalls[0]?.status, 'rejected');
  assert.equal(refused.toolCalls[0]?.failureCode, 'not_found');
});

test('a search batched with business calls runs only the search; the business calls are never dispatched in that step', async () => {
  const mcp = new StubMcp(() => success({}));
  const mixed = callsOf(['search', TOOL_SEARCH_NAME, { query: 'save' }], ['write', 'save']);
  const h = harness([mixed, callsOf(['write-2', 'save']), finalText('Done')], mcp, { input: { toolDiscovery: { mode: 'on' } } });
  const result = await run(h);
  assert.equal(result.status, 'completed', 'no longer an invalid response that fails the run');
  assert.deepEqual(mcp.calls.map(call => call.toolCallId), ['write-2'], 'the batched business call never ran; the repeat after the search did');
  assert.ok(h.model.requests[1]?.messages.some(message => message.role === 'tool' && message.toolCallId === 'search'));
  assert.ok(!h.model.requests[1]?.messages.some(message => message.role === 'assistant' && message.toolCalls?.some(call => call.id === 'write')),
    'the dropped call leaves no unanswered tool call in the history');
});

test('pinned core tools are offered from the first step by alias or remote name, without a search', async () => {
  const mcp = new StubMcp(() => success({}));
  const h = harness([callsOf(['c1', 'os__os_info']), finalText('End')], mcp, { input: {
    tools: [runtimeTool('os__os_info', 'os_info'), runtimeTool('os__os_file_read', 'os_file_read'), runtimeTool('save')],
    toolDiscovery: { mode: 'on', pinned: ['os_info', 'save'] } } });
  const result = await run(h);
  assert.deepEqual(h.model.requests[0]?.tools.map(tool => tool.name), [TOOL_SEARCH_NAME, 'os__os_info', 'save', ASK_USER]);
  assert.equal(result.toolCalls[0]?.status, 'succeeded');
});
test('control call IDs cannot be reused as business call IDs', async () => {
  const mcp = new StubMcp(() => success({}));
  // Invalid responses are retried twice before the run fails: one search step plus three invalid reuse attempts.
  const h = harness([callsOf(['same', TOOL_SEARCH_NAME, { query: 'save' }]), callsOf(['same', 'save']), callsOf(['same', 'save']),
    callsOf(['same', 'save'])], mcp, { input: { toolDiscovery: { mode: 'on' }, maxModelCalls: 4 } });
  const result = await run(h); assert.equal(result.reason, 'invalid_model_response'); assert.equal(mcp.calls.length, 0);
});

test('excess discovery calls stop under a durable search ceiling without MCP side effects', async () => {
  const mcp = new StubMcp(() => success({}));
  const h = harness([callsOf(['search-1', TOOL_SEARCH_NAME, { query: 'missing' }]),
    callsOf(['search-2', TOOL_SEARCH_NAME, { query: 'save' }])], mcp, { input: { toolDiscovery: { mode: 'on', maxSearchCalls: 1 } } });
  const result = await run(h); assert.equal(result.reason, 'tool_search_limit'); assert.equal(result.modelCalls, 2);
  assert.equal(mcp.calls.length, 0);
});

test('follow-up run inherits prior active tools on the first model call so tools do not change on step 2', async () => {
  const mcp = new StubMcp(() => success({ ok: true }));
  const base = testContext();
  const prior = [
    ...base.history.messages,
    parseMessage({ id: 'a1', role: 'assistant', content: [], toolCalls: [{ id: 'c1', name: 'margin__journal', arguments: {} }] }),
    parseMessage({ id: 't1', role: 'tool', toolCallId: 'c1', outcome: 'success', content: [{ type: 'text', text: 'ok' }] }),
    parseMessage({ id: 'u2', role: 'user', content: [{ type: 'text', text: 'next' }] }),
  ];
  const h = harness([callsOf(['c2', 'margin__journal', {}]), finalText('Done')], mcp, {
    input: {
      tools: [runtimeTool('margin__journal'), runtimeTool('workin__payroll')],
      toolDiscovery: { mode: 'on', pinned: ['workin__payroll'] },
      history: { ...base.history, messages: prior },
    },
  });
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.deepEqual(h.model.requests[0]?.tools.map(tool => tool.name), [TOOL_SEARCH_NAME, 'workin__payroll', 'margin__journal', ASK_USER]);
  assert.deepEqual(h.model.requests[1]?.tools, h.model.requests[0]?.tools);
});
