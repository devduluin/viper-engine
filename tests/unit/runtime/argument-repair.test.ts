import assert from 'node:assert/strict';
import test from 'node:test';
import type { JsonObject } from '../../../src/contracts/messages/json.js';
import { coerceArguments } from '../../../src/agent/execution/coerce-arguments.js';
import { JsonSchemaToolValidator } from '../../../src/adapters/validation/tool-schema.js';
import { callsOf, finalText, harness, run, runtimeTool, StubMcp, success } from './harness.js';

const processList: JsonObject = { type: 'object', additionalProperties: false,
  properties: { name: { type: 'string' }, pid: { type: 'integer', exclusiveMinimum: 0 }, limit: { type: 'integer', minimum: 1 } } };
const projectCheck: JsonObject = { type: 'object', additionalProperties: false,
  properties: { tests: { type: 'array', items: { type: 'string' } }, verbose: { type: 'boolean' }, params: { type: 'object' } } };

test('string-typed values are repaired only where the schema asks for numbers, booleans, arrays or objects', () => {
  assert.deepEqual(coerceArguments(processList, { pid: '29332', name: '42' }), { pid: 29332, name: '42' }, 'a string field stays a string');
  assert.deepEqual(coerceArguments(projectCheck, { tests: '["a.test.mjs", "b.test.mjs"]', verbose: 'true', params: '{"title": "x"}' }),
    { tests: ['a.test.mjs', 'b.test.mjs'], verbose: true, params: { title: 'x' } });
  assert.deepEqual(coerceArguments(processList, { pid: 'not a number' }), { pid: 'not a number' }, 'unrepairable text is left for the validator');
  assert.deepEqual(coerceArguments(processList, { pid: '1.5' }), { pid: '1.5' }, 'a fraction is not an integer');
  assert.deepEqual(coerceArguments(projectCheck, { tests: '{"not": "an array"}' }), { tests: '{"not": "an array"}' });
});

test('a call that only fails on string-typed values is repaired before history, so dispatch gets the typed arguments', async () => {
  const mcp = new StubMcp(() => success({ ok: true }));
  const tool = { ...runtimeTool('process_list'), definition: { ...runtimeTool('process_list').definition, inputSchema: processList } };
  const h = harness([callsOf(['p1', 'process_list', { pid: '29332' }]), finalText('done')], mcp,
    { input: { tools: [tool] }, deps: { validator: new JsonSchemaToolValidator() } });
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.deepEqual(mcp.calls[0]?.arguments, { pid: 29332 });
  const assistant = result.messages.find(message => message.role === 'assistant' && message.toolCalls?.length);
  assert.ok(assistant?.role === 'assistant' && assistant.toolCalls?.[0]?.arguments['pid'] === 29332, 'history records the repaired call');
});

test('an invalid call that cannot be repaired is rejected with the failing field and rule', async () => {
  const mcp = new StubMcp(() => assert.fail('no dispatch'));
  const tool = { ...runtimeTool('process_list'), definition: { ...runtimeTool('process_list').definition, inputSchema: processList } };
  const h = harness([callsOf(['p1', 'process_list', { pid: 'abc' }]), finalText('done')], mcp,
    { input: { tools: [tool] }, deps: { validator: new JsonSchemaToolValidator() } });
  const result = await run(h);
  const evidence = h.model.requests[1]?.messages.at(-1);
  assert.equal(mcp.calls.length, 0);
  assert.match(JSON.stringify(evidence?.content), /\/pid must be integer/);
  assert.equal(result.toolCalls[0]?.status, 'rejected');
});
