import assert from 'node:assert/strict';
import test from 'node:test';
import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { AssistantReplayCache, assistantKey } from '../../../src/adapters/models/anthropic/replay-cache.js';
import { planNativeSearch } from '../../../src/adapters/models/anthropic/tool-search.js';
import { turnReplayKey } from '../../../src/adapters/models/anthropic/tool-search-replay.js';
import { toAnthropicParams } from '../../../src/adapters/models/anthropic/to-request.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { scopeFromAuthenticatedIdentity } from '../../../src/contracts/identity/scope.js';
import type { AssistantMessage, Message } from '../../../src/contracts/messages/message.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { ModelRequest } from '../../../src/contracts/models/gateway.js';
import { replayIntraTurn } from '../../../src/agent/context/intra-turn.js';

const read = 'os__read';
const discovered = 'os__discovered';
const names = ['viper__search_tools', read, discovered, ...Array.from({ length: 32 }, (_, index) => `os__test_${index}`)];
const tools = names.map(name => ({ name, inputSchema: { type: 'object' } }));
const user = parseMessage({ role: 'user', id: 'user', content: [{ type: 'text', text: 'Inspect the report' }] });
const search = (id: string): BetaContentBlock => ({ type: 'server_tool_use', id, name: 'tool_search_tool_regex', input: { pattern: 'discovered' } });
const found = (id: string): BetaContentBlock => ({ type: 'tool_search_tool_result', tool_use_id: id,
  content: { type: 'tool_search_tool_search_result', tool_references: [{ type: 'tool_reference', tool_name: discovered }] } });
const clientBlock = (index: number, name: string): Extract<BetaContentBlock, { type: 'tool_use' }> =>
  ({ type: 'tool_use', id: `toolu_${index}`, name, input: {} });

function turn(index: number, name: string): AssistantMessage {
  const message = parseMessage({ role: 'assistant', id: `a${index}`, content: [],
    toolCalls: [{ id: `toolu_${index}`, name, arguments: {} }] });
  assert.equal(message.role, 'assistant');
  return message;
}

function history(count: number, nameFor: (index: number) => string = index => index === 2 ? discovered : read): ModelRequest {
  const messages: Message[] = [user];
  for (let index = 1; index <= count; index++) messages.push(turn(index, nameFor(index)), parseMessage({ role: 'tool',
    id: `result_${index}`, toolCallId: `toolu_${index}`, content: [{ type: 'text', text: 'ok' }], outcome: 'success' }));
  return { messages, tools, model: 'claude-sonnet-5-5', maxOutputTokens: 512,
    conversationId: parseId('conversation', 'c'), runId: parseId('run', 'r'), stepId: parseId('step', 's'),
    modelCallId: parseId('model_call', 'm'), scope: scopeFromAuthenticatedIdentity({ actorId: parseId('actor', 'owner'), appId: parseId('app', 'app') }) };
}

function storedPlan(request: ModelRequest, ...entries: readonly (readonly [number, readonly BetaContentBlock[]])[]) {
  const stored = new Map(entries.map(([index, blocks]) => {
    const assistant = request.messages.find(message => message.id === `a${index}`);
    assert.ok(assistant?.role === 'assistant');
    return [turnReplayKey(request, assistant)!, blocks];
  }));
  return planNativeSearch(request, { eagerNames: [read], replay: {
    async loadMany(keys) { return new Map(keys.flatMap(key => stored.has(key) ? [[key, stored.get(key)] as const] : [])); },
    async save() {},
  } });
}

const call = search('srvtoolu_pair');
const answer = found('srvtoolu_pair');
const split = [[1, [call, clientBlock(1, read)]], [2, [answer, clientBlock(2, discovered)]]] as const;
const wire = (request: ModelRequest, native: Awaited<ReturnType<typeof planNativeSearch>>) =>
  toAnthropicParams(request, { effort: 'medium', fallbacks: false, promptCache: { ttl: '5m' } }, new AssistantReplayCache(), native);

test('32 turns preserve the exact split search replay and 33 restore the orphaned tool definition', async () => {
  const before = history(32), intact = await storedPlan(before, ...split);
  assert.ok(intact);
  assert.deepEqual([...intact.replay], [['a1', split[0][1]], ['a2', split[1][1]]]);
  assert.ok(intact.deferred.has(discovered));
  const after = history(33), bounded = await storedPlan(after, ...split);
  assert.ok(bounded);
  assert.equal(bounded.replay.size, 0);
  assert.equal(bounded.deferred.has(discovered), false);
  assert.ok(bounded.deferred.has('os__test_0'));
  const params = wire(after, bounded);
  assert.doesNotMatch(JSON.stringify(params.messages), /server_tool_use|tool_search_tool_result/);
  assert.match(JSON.stringify(params.messages), /toolu_2.*os__discovered/);

  const independent = [search('srvtoolu_later'), found('srvtoolu_later'), clientBlock(3, read)];
  const mixed = await storedPlan(after, ...split, [3, independent]);
  assert.ok(mixed);
  assert.deepEqual([...mixed.replay], [['a3', independent]]);
  assert.equal(mixed.deferred.has(discovered), false, 'the later search cannot load an earlier client call');
});

test('restored args-only compaction preserves assistant text and drops stale thinking and both native search halves', async () => {
  const note = { type: 'text' as const, text: 'Confirmed count: 84' };
  const wireNote = { ...note, citations: null };
  const args = { path: './report.txt', payload: 'data '.repeat(300) };
  const before = history(32);
  const first = parseMessage({ role: 'assistant', id: 'a1', content: [note],
    toolCalls: [{ id: 'toolu_1', name: read, arguments: args }] });
  assert.equal(first.role, 'assistant');
  const original = { ...before, messages: [user, first, ...before.messages.slice(2)] };
  const thinking = { type: 'thinking' as const, thinking: 'old-provider-block', signature: 'old-signature' };
  const archived = [[1, [thinking, call, wireNote, { ...clientBlock(1, read), input: args }]], split[1]] as const;
  const cache = new AssistantReplayCache();
  cache.remember(assistantKey(original, first, [user]), [thinking, wireNote, { ...clientBlock(1, read), input: args }]);
  const originalWire = wire(original, await storedPlan(original, ...archived));
  assert.match(JSON.stringify(originalWire.messages), /old-signature/);
  assert.match(JSON.stringify(originalWire.messages), /srvtoolu_pair/);

  const serialized = JSON.stringify([[first.id, 'args_only_v1']]);
  const entries = JSON.parse(serialized) as Parameters<typeof replayIntraTurn>[0];
  const resumed = { ...original, messages: replayIntraTurn(entries)(original.messages) };
  const native = await storedPlan(resumed, ...archived);
  assert.ok(native);
  assert.equal(native.replay.size, 0);
  assert.equal(native.deferred.has(discovered), false);
  const settings = { effort: 'medium' as const, fallbacks: false, promptCache: { ttl: '5m' as const } };
  const restarted = toAnthropicParams(resumed, settings, new AssistantReplayCache(), native);
  const warm = toAnthropicParams(resumed, settings, cache, native);
  assert.deepEqual(warm.messages, restarted.messages);
  const body = JSON.stringify(restarted.messages);
  assert.match(body, /Confirmed count: 84/);
  assert.match(body, /toolu_2.*os__discovered/);
  assert.doesNotMatch(body, /old-signature|srvtoolu_pair|tool_search_tool_result/);
});

test('same-turn search pairs survive and only the latest client continuation can keep a pending search', async () => {
  const request = history(2), native = await storedPlan(request,
    [1, [search('srvtoolu_old'), clientBlock(1, read)]],
    [2, [call, answer, search('srvtoolu_pending'), clientBlock(2, discovered)]]);
  assert.ok(native);
  assert.deepEqual([...native.replay.keys()], ['a2']);
  assert.match(JSON.stringify(wire(request, native).messages), /srvtoolu_pending/);
  const later = await storedPlan(history(3), [2, [call, answer, search('srvtoolu_pending'), clientBlock(2, discovered)]]);
  assert.ok(later);
  assert.equal(later.replay.size, 0);
});

test('removing an orphan turn invalidates a dependent turn and respects the eager rescue budget', async () => {
  const request = history(11, index => index <= 2 ? read : `os__test_${index}`);
  const native = await storedPlan(request,
    [1, [found('srvtoolu_missing'), call, clientBlock(1, read)]], [2, [answer, clientBlock(2, read)]]);
  assert.equal(native, undefined);
  const belowBudget = await storedPlan(history(10, index => index <= 2 ? read : `os__test_${index}`),
    [1, [found('srvtoolu_missing'), call, clientBlock(1, read)]], [2, [answer, clientBlock(2, read)]]);
  assert.ok(belowBudget);
  assert.equal(belowBudget.replay.size, 0);
  assert.equal(belowBudget.deferred.has('os__test_10'), false);
});

test('the final wire guard rebuilds an invalid hand-crafted plan with ordinary tool results and eager tools', () => {
  const request = history(3), params = wire(request, { replay: new Map([['a2', [answer, clientBlock(2, discovered)]]]),
    localResults: new Map([['toolu_2', [{ type: 'tool_reference', tool_name: discovered }]]]), deferred: new Set([discovered]) });
  assert.doesNotMatch(JSON.stringify(params.messages), /tool_search_tool_result|tool_reference/);
  assert.ok(params.tools?.every(tool => 'input_schema' in tool && tool.defer_loading !== true));
  assert.match(JSON.stringify(params.messages), /toolu_2.*os__discovered/);
});
