import assert from 'node:assert/strict';
import test from 'node:test';
import { DISPATCH_TOOL_NAME, planCompactTools } from '../../../src/adapters/models/openai/compact-tools.js';
import { OpenAIModelGateway } from '../../../src/adapters/models/openai/gateway.js';
import { toolSignature } from '../../../src/adapters/models/openai/tool-signature.js';
import { TOOL_SEARCH_NAME } from '../../../src/contracts/discovery/state.js';
import type { JsonObject } from '../../../src/contracts/messages/json.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { ModelRequest, ModelToolDefinition } from '../../../src/contracts/models/gateway.js';
import { TestClock } from '../../support/agent/identity.js';
import { modelRequest, modelUser } from '../../support/anthropic/request.js';
import { FakeOpenAI } from '../../support/openai/fake-api.js';

const tool = (name: string): ModelToolDefinition => ({ name, description: `Purpose of ${name}.`,
  inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } });
const rare = Array.from({ length: 9 }, (_, index) => tool(`os__rare_${index}`));
const stable = [tool(TOOL_SEARCH_NAME), tool('os__grep'), ...rare];
const options = { eagerNames: ['grep', 'viper_ask_user'] };
const withTools = (tools: readonly ModelToolDefinition[]): Partial<ModelRequest> => ({ tools, stableToolCount: stable.length });
const called = (id: string, name: string, args: JsonObject) =>
  parseMessage({ id: `assistant-${id}`, role: 'assistant', content: [], toolCalls: [{ id, name, arguments: args }] });
const answered = (id: string, text: string) =>
  parseMessage({ id: `tool-${id}`, role: 'tool', toolCallId: id, outcome: 'success', content: [{ type: 'text', text }] });

function gatewayOf(fake: FakeOpenAI) {
  return new OpenAIModelGateway({ api: fake.client.chat.completions, clock: new TestClock(Date.now()),
    settings: { replayReasoning: true }, compactTools: options });
}
const dispatched = (args: string) => ({ reasoning: ['think'], toolCalls: [{ id: 'call-1', name: DISPATCH_TOOL_NAME, argumentFragments: [args] }] });

test('rare tools travel as signatures, and the engine sees the real call', async () => {
  const fake = new FakeOpenAI([dispatched('{"name":"os__rare_3","arguments":{"id":"x"}}'), { text: ['done'] }]);
  const gateway = gatewayOf(fake);
  const result = await gateway.generate(modelRequest(undefined, withTools(stable)));
  assert.ok(result.ok && result.decision.kind === 'tool_calls');
  assert.deepEqual(result.decision.calls.map(call => [call.name, call.arguments]), [['os__rare_3', { id: 'x' }]]);
  const sent = fake.bodies[0]?.['tools'] as { function: { name: string; description: string } }[];
  assert.deepEqual(sent.map(item => item.function.name), [TOOL_SEARCH_NAME, 'os__grep', DISPATCH_TOOL_NAME]);
  assert.match(sent[2]?.function.description ?? '', /os__rare_3\{id:string\} - Purpose of os__rare_3\./);

  const history: readonly Message[] = [modelUser, called('call-1', 'os__rare_3', { id: 'x' }), answered('call-1', 'ok')];
  assert.ok((await gateway.generate(modelRequest(history, withTools(stable)))).ok);
  const turn = (fake.bodies[1]?.['messages'] as Record<string, unknown>[])[1];
  assert.deepEqual(turn?.['tool_calls'], [{ id: 'call-1', type: 'function',
    function: { name: DISPATCH_TOOL_NAME, arguments: '{"name":"os__rare_3","arguments":{"id":"x"}}' } }]);
  assert.equal(turn?.['reasoning_content'], 'think');
});

test('a tool found by search arrives in the search result and leaves the tool list unchanged', () => {
  const before = planCompactTools(modelRequest(undefined, withTools(stable)), options);
  const found = JSON.stringify({ code: 'ok', matches: [{ name: 'mail__send', source: 'mail', description: '' }] });
  const history = [modelUser, called('s1', TOOL_SEARCH_NAME, { query: 'mail' }), answered('s1', found)];
  const after = planCompactTools(modelRequest(history, withTools([...stable, tool('mail__send')])), options);
  assert.deepEqual(after?.request.tools, before?.request.tools);
  const result = after?.request.messages[2];
  assert.ok(result?.role === 'tool');
  assert.match(JSON.stringify(result.content[1]), /mail__send\{id:string\}/);
  // Its search result is gone (compacted history, or found in an earlier run): the signature follows the user's message, the list stays.
  const carried = planCompactTools(modelRequest([modelUser], withTools([...stable, tool('mail__send')])), options);
  assert.ok(carried);
  assert.deepEqual(carried.request.tools, before?.request.tools);
  assert.deepEqual(carried.request.messages[0]?.content.slice(0, modelUser.content.length), modelUser.content);
  assert.match(JSON.stringify(carried.request.messages[0]?.content.at(-1)), /mail__send\{id:string\}/);
});

test('sloppy dispatcher arguments still reach the right tool and a missing name is not guessed', () => {
  const restore = planCompactTools(modelRequest(undefined, withTools(stable)), options)?.restore;
  assert.ok(restore);
  const call = (args: unknown) => restore({ id: 'c', name: DISPATCH_TOOL_NAME, arguments: args });
  assert.deepEqual(call({ name: 'os__rare_1', arguments: '{"id":"x"}' }), { id: 'c', name: 'os__rare_1', arguments: { id: 'x' } });
  assert.deepEqual(call({ name: 'os__rare_1', id: 'x' }), { id: 'c', name: 'os__rare_1', arguments: { id: 'x' } });
  assert.equal(call({ arguments: {} }).name, DISPATCH_TOOL_NAME);
  assert.equal(call({ name: 'os__rare_1', arguments: '{bad' }).name, DISPATCH_TOOL_NAME);
  assert.equal(restore({ id: 'c', name: 'os__grep', arguments: {} }).name, 'os__grep');
});

test('nothing changes without the option, without tool search, or for a short tool list', () => {
  assert.equal(planCompactTools(modelRequest(undefined, withTools(stable)), undefined), undefined);
  assert.equal(planCompactTools(modelRequest(undefined, { tools: stable.slice(1) }), options), undefined);
  assert.equal(planCompactTools(modelRequest(undefined, { tools: stable.slice(0, 6) }), options), undefined);
  // Tools found during the run do not count: the list must not change its form halfway.
  const short = [...stable.slice(0, 6), ...Array.from({ length: 9 }, (_, index) => tool(`mail__late_${index}`))];
  assert.equal(planCompactTools(modelRequest(undefined, { tools: short, stableToolCount: 6 }), options), undefined);
});

test('signatures keep required marks, choices, lists and nested objects', () => {
  assert.equal(toolSignature({ name: 't', inputSchema: { type: 'object', required: ['a'], properties: {
    a: { enum: ['x', 'y'] }, b: { type: 'array', items: { type: 'string' } }, c: { anyOf: [{ type: 'string' }, { type: 'number' }] },
    d: { type: 'object', properties: { e: { type: 'boolean' } } }, f: { type: 'integer', minimum: 1, maximum: 50 }, g: { type: 'number', minimum: 0 } } } }),
  't{a:"x"|"y", b?:string[], c?:string|number, d?:{e?:boolean}, f?:integer(1..50), g?:number(0..)}');
});

test('the full form keeps every rule: whole description, argument notes and limits', () => {
  const long = `Fill cells. ${'Keep the header row. '.repeat(20)}Never overwrite totals.`;
  const fill: ModelToolDefinition = { name: 'sheet__fill', description: long, inputSchema: { type: 'object', required: ['fills'], properties: {
    fills: { type: 'array', maxItems: 1, items: { type: 'object', required: ['formula'], properties: {
      formula: { type: 'string', pattern: '^=.+', description: 'Formula with {row} replaced by each row number.' } } } } } } };
  assert.equal(toolSignature(fill, true),
    `sheet__fill{fills:{formula:string<^=.+> /*Formula with {row} replaced by each row number.*/}[](..1)} - ${long}`);
  assert.doesNotMatch(toolSignature(fill), /replaced by each row/);
  const plan = planCompactTools(modelRequest(undefined, withTools([...stable.slice(0, -1), fill])), 
    { ...options, fullText: name => name.startsWith('sheet__') });
  const listed = plan?.request.tools.at(-1)?.description ?? '';
  assert.match(listed, /\{row\} replaced by each row number/);
  assert.match(listed, /os__rare_1\{id:string\} - Purpose/);
});
