import assert from 'node:assert/strict';
import test from 'node:test';
import { assertMessageHistory } from '../../../src/contracts/messages/history.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import type { JsonObject } from '../../../src/contracts/messages/json.js';
import type { McpToolOutcome } from '../../../src/contracts/mcp/outcome.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { callsOf, finalText, harness, run, runtimeTool, StubMcp, success, toolError } from './harness.js';

function fullHistory(h: ReturnType<typeof harness>, appended: readonly Message[]): readonly Message[] {
  return [...h.input.history.messages, ...appended];
}

test('final-only answer completes without any MCP dispatch', async () => {
  const mcp = new StubMcp(() => assert.fail('no dispatch expected'));
  const h = harness([finalText('Hello')], mcp);
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.equal(result.reason, 'final_answer');
  assert.equal(result.modelCalls, 1);
  assert.equal(mcp.calls.length, 0);
  assert.deepEqual(result.messages.map(message => message.role), ['assistant']);
  assert.equal(Object.isFrozen(result), true);
});

test('tool result is fed back to the next model call and pairing is preserved', async () => {
  const mcp = new StubMcp(request => success({ id: String(request.arguments['id']), stock: 5 }));
  const h = harness([callsOf(['c1', 'lookup', { id: 'item-1' }]), finalText('Stock: 5')], mcp);
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.equal(mcp.calls.length, 1);
  assert.equal(mcp.calls[0]?.toolCallId, 'c1');
  assert.equal(mcp.calls[0]?.tool.name, 'lookup');
  const evidence = h.model.requests[1]?.messages.at(-1);
  assert.equal(evidence?.role, 'tool');
  assert.ok(evidence?.role === 'tool' && evidence.toolCallId === 'c1' && evidence.outcome === 'success');
  assert.deepEqual(evidence.content.at(-1), { type: 'json', data: { id: 'item-1', stock: 5 } });
  assertMessageHistory(fullHistory(h, result.messages), { allowPendingToolCalls: false });
});

test('multi-step chain runs one model call per step in order', async () => {
  const mcp = new StubMcp(request => success({ name: request.tool.name }));
  const h = harness([
    callsOf(['c1', 'lookup', { id: 'item-1' }]), callsOf(['c2', 'save', { text: 'x' }]), finalText('Done'),
  ], mcp);
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.deepEqual(mcp.calls.map(call => call.toolCallId), ['c1', 'c2']);
  assert.deepEqual(result.messages.map(message => message.role), ['assistant', 'tool', 'assistant', 'tool', 'assistant']);
  assert.equal(h.model.requests.length, 3);
  assert.equal(h.model.remaining, 0);
});

test('a fluent final answer after only failed calls is a failed run; mixed evidence is partial', async () => {
  const failing = harness([callsOf(['c1', 'lookup', { id: 'missing' }]), finalText('Item was not found')],
    new StubMcp(() => toolError()));
  const failed = await run(failing);
  assert.deepEqual([failed.status, failed.reason], ['failed', 'tool_failures']);
  assert.equal(failed.toolCalls[0]?.failureCode, 'not_found');
  const mixed = harness([callsOf(['c1', 'lookup', { id: 'a' }], ['c2', 'lookup', { id: 'missing' }]), finalText('Half')],
    new StubMcp(request => request.arguments['id'] === 'a' ? success({ ok: true }) : toolError()));
  const partial = await run(mixed);
  assert.deepEqual([partial.status, partial.reason], ['partial', 'tool_failures']);
  assert.deepEqual(partial.toolCalls.map(call => call.status), ['succeeded', 'failed']);
});

test('a failed call that the same tool later retried successfully completes with an explicit recovered reason', async () => {
  // 2026-12-05: 45 of 85 partial/tool_failures runs had every failed tool succeed again later in the run.
  let attempts = 0;
  const retried = harness([callsOf(['c1', 'lookup', { id: 'a' }]), callsOf(['c2', 'lookup', { id: 'a' }]), finalText('Found')],
    new StubMcp(() => (attempts++ === 0 ? toolError() : success({ ok: true }))));
  const recovered = await run(retried);
  assert.deepEqual([recovered.status, recovered.reason], ['completed', 'recovered_tool_failures']);
  assert.deepEqual(recovered.toolCalls.map(call => call.status), ['failed', 'succeeded']);
  // A different tool succeeding afterwards does not recover the failed one.
  const other = harness([callsOf(['c1', 'save', { text: 'x' }]), callsOf(['c2', 'lookup', { id: 'a' }]), finalText('Saved?')],
    new StubMcp(request => request.tool.name === 'save' ? toolError() : success({ ok: true })));
  const unrecovered = await run(other);
  assert.deepEqual([unrecovered.status, unrecovered.reason], ['partial', 'tool_failures']);
  // Same tool on a different target (lookup(A) failed, lookup(B) succeeded) must stay partial, not recovered.
  const differentTarget = harness([callsOf(['c1', 'lookup', { id: 'A' }]), callsOf(['c2', 'lookup', { id: 'B' }]), finalText('Only B')],
    new StubMcp(request => request.arguments['id'] === 'A' ? toolError() : success({ price: 20 })));
  const diff = await run(differentTarget);
  assert.deepEqual([diff.status, diff.reason], ['partial', 'tool_failures']);
  // Same tool + same arguments in the same parallel batch is not a retry after seeing the failure.
  let batchCalls = 0;
  const sameBatch = harness([callsOf(['c1', 'lookup', { id: 'a' }], ['c2', 'lookup', { id: 'a' }]), finalText('Done')],
    new StubMcp(() => (batchCalls++ === 0 ? toolError() : success({ ok: true }))));
  const batched = await run(sameBatch);
  assert.deepEqual([batched.status, batched.reason], ['partial', 'tool_failures']);
  // Review 2026-12-05: a failure that may have had an effect (e.g. write A failed, write B succeeded) is not recovered
  // by a later success of the same tool; only input rejected before any effect and retried identically is.
  let writes = 0;
  const effectful = harness([callsOf(['c1', 'save', { text: 'a' }]), callsOf(['c2', 'save', { text: 'a' }]), finalText('Wrote')],
    new StubMcp(() => (writes++ === 0
      ? { status: 'error', content: [], error: { code: 'unknown', message: 'disk error', retryable: false } }
      : success({ ok: true }))));
  const notProven = await run(effectful);
  assert.deepEqual([notProven.status, notProven.reason], ['partial', 'tool_failures']);
  let changed = 0;
  const changedArgs = harness([callsOf(['c1', 'save', { text: 'bad' }]), callsOf(['c2', 'save', { text: 'a' }]), finalText('Wrote')],
    new StubMcp(() => (changed++ === 0 ? toolError('invalid_value') : success({ ok: true }))));
  const argsChanged = await run(changedArgs);
  assert.deepEqual([argsChanged.status, argsChanged.reason], ['partial', 'tool_failures']);
  let rejects = 0;
  const rejected = harness([callsOf(['c1', 'save', { text: 'a' }]), callsOf(['c2', 'save', { text: 'a' }]), finalText('Wrote')],
    new StubMcp(() => (rejects++ === 0 ? toolError('invalid_value') : success({ ok: true }))));
  assert.deepEqual([(await run(rejected)).status, 'ok'], ['completed', 'ok']);
});

const failure = (code: 'unknown' | 'permission' | 'timeout') =>
  ({ status: 'error', content: [], error: { code, message: `fixture ${code}`, retryable: false } }) as const;
const readTools = { input: { tools: [runtimeTool('read', 'read', true), runtimeTool('search', 'search', true), runtimeTool('save')] } };

test('a failed read-only call is recovered by a read-only success in a later step, never by a write or an environment failure', async () => {
  // 2026-12-22 bench: a guessed path failed, a search found the data, the answer was right, yet the run ended partial.
  // Later step, different tool and arguments: recovered.
  const later = harness([callsOf(['c1', 'read', { path: 'guess' }]), callsOf(['c2', 'search', { q: 'x' }]), finalText('Found it')],
    new StubMcp(request => request.tool.name === 'read' ? failure('unknown') : success({ hit: 1 })), readTools);
  const recovered = await run(later);
  assert.deepEqual([recovered.status, recovered.reason], ['completed', 'recovered_tool_failures']);
  assert.deepEqual(recovered.toolCalls.map(call => [call.status, call.readOnly]), [['failed', true], ['succeeded', true]]);
  const notFound = harness([callsOf(['c1', 'read', { path: 'guess' }]), callsOf(['c2', 'read', { path: 'right' }]), finalText('Found it')],
    new StubMcp(request => request.arguments['path'] === 'guess' ? toolError() : success({ hit: 1 })), readTools);
  assert.equal((await run(notFound)).status, 'completed');
  // A read in the same batch was sent before the agent saw the failure: it is not a reaction, the run stays partial.
  const sameBatch = harness([callsOf(['c1', 'read', { path: 'guess' }], ['c2', 'search', { q: 'x' }]), finalText('Found it')],
    new StubMcp(request => request.tool.name === 'read' ? failure('unknown') : success({ hit: 1 })), readTools);
  assert.deepEqual([(await run(sameBatch)).status, 'ok'], ['partial', 'ok']);
  // The failure stays in the evidence, and nothing recovers it when no read succeeds afterwards.
  const lastFails = harness([callsOf(['c1', 'search', { q: 'x' }]), callsOf(['c2', 'read', { path: 'guess' }]), finalText('?')],
    new StubMcp(request => request.tool.name === 'read' ? failure('unknown') : success({ hit: 1 })), readTools);
  assert.deepEqual([(await run(lastFails)).status, 'ok'], ['partial', 'ok']);
  // A write (not read-only) succeeding afterwards does not recover a read.
  const writeAfter = harness([callsOf(['c1', 'read', { path: 'guess' }]), callsOf(['c2', 'save', { text: 'x' }]), finalText('Saved')],
    new StubMcp(request => request.tool.name === 'read' ? failure('unknown') : success({ ok: true })), readTools);
  assert.equal((await run(writeAfter)).status, 'partial');
  // Environment failures of a read-only tool are not covered: permission and timeout stay partial.
  for (const code of ['permission', 'timeout'] as const) {
    const env = harness([callsOf(['c1', 'read', { path: 'secret' }]), callsOf(['c2', 'search', { q: 'x' }]), finalText('Partly')],
      new StubMcp(request => request.tool.name === 'read' ? failure(code) : success({ hit: 1 })), readTools);
    assert.equal((await run(env)).status, 'partial', code);
  }
  // Without the read-only hint the old rule applies unchanged (failure code unknown is never recovered by another call).
  const noHint = harness([callsOf(['c1', 'lookup', { id: 'a' }], ['c2', 'lookup', { id: 'b' }]), finalText('Half')],
    new StubMcp(request => request.arguments['id'] === 'a' ? failure('unknown') : success({ ok: true })));
  const plain = await run(noHint);
  assert.equal(plain.status, 'partial');
  assert.equal(plain.toolCalls[0]?.readOnly, undefined);
  // readOnlyHint is the server's own claim: a read on another server cannot vouch for it.
  const base = runtimeTool('search', 'search', true);
  const serverB = parseId('mcp_server', 'server-b');
  const connectionB = Object.freeze({ id: parseId('mcp_connection', 'connection-b'), serverId: serverB });
  const foreign = { ...base, context: { ...base.context, connection: connectionB },
    definition: { ...base.definition, ref: { ...base.definition.ref, connectionId: connectionB.id, serverId: serverB } } };
  const otherServer = harness([callsOf(['c1', 'read', { path: 'guess' }]), callsOf(['c2', 'search', { q: 'x' }]), finalText('Found it')],
    new StubMcp(request => request.tool.name === 'read' ? failure('unknown') : success({ hit: 1 })),
    { input: { tools: [runtimeTool('read', 'read', true), foreign] } });
  assert.equal((await run(otherServer)).status, 'partial');
});

const withEvidence = (outcome: McpToolOutcome, recovery: JsonObject): McpToolOutcome =>
  ({ ...outcome, privateMeta: { envelope: { _meta: { 'viper/recovery': recovery } } } });
const shellRun = async (steps: readonly McpToolOutcome[], batched = false) => {
  const ids = steps.map((_, index): [string, string, JsonObject] => [`c${index}`, 'shell', { n: index }]);
  const replies = batched ? [callsOf(...ids)] : ids.map(id => callsOf(id));
  const stop = await run(harness([...replies, finalText('Done')], new StubMcp(request => steps[Number(request.arguments['n'])]!),
    { input: { tools: [runtimeTool('shell')] } }));
  return stop.status;
};

test('a call refused before running is recovered by a later success, never by the same batch or by nothing', async () => {
  const refused = withEvidence(failure('unknown'), { notExecuted: true });
  assert.equal(await shellRun([refused, success({ ok: true })]), 'completed');
  assert.equal(await shellRun([refused, success({ ok: true })], true), 'partial');
  assert.equal(await shellRun([success({ ok: true }), refused]), 'partial');
  assert.equal(await shellRun([refused]), 'failed');
  // The same failure without the server's evidence may have had an effect.
  assert.equal(await shellRun([failure('unknown'), success({ ok: true })]), 'partial');
  assert.equal(await shellRun([withEvidence(failure('unknown'), { notExecuted: 'yes' }), success({ ok: true })]), 'partial');
});

test('a failed verification is recovered only when every check it reported passes in a later step', async () => {
  const failed = (...checks: string[]) => withEvidence(failure('unknown'), { checks });
  const passed = (...checks: string[]) => withEvidence(success({ ok: true }), { checks });
  assert.equal(await shellRun([failed('test'), passed('test')]), 'completed');
  assert.equal(await shellRun([failed('test', 'lint'), passed('test'), passed('lint')]), 'completed');
  assert.equal(await shellRun([failed('test', 'lint'), passed('test')]), 'partial');
  assert.equal(await shellRun([failed('test'), passed('build')]), 'partial');
  // `npm test | tail` succeeds while tests fail: a success without the check ID proves nothing.
  assert.equal(await shellRun([failed('test'), success({ ok: true })]), 'partial');
  // It broke again after passing.
  assert.equal(await shellRun([failed('test'), passed('test'), failed('test')]), 'partial');
  assert.equal(await shellRun([failed('test'), passed('test')], true), 'partial');
});

test('needs_input pauses without dispatch and records the question', async () => {
  const h = harness([{ ok: true, decision: { kind: 'needs_input', question: 'Which item ID?' }, usage: { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } }],
    new StubMcp(() => assert.fail('no dispatch expected')));
  const result = await run(h);
  assert.deepEqual([result.status, result.reason, result.question], ['waiting_for_input', 'needs_input', 'Which item ID?']);
  assert.deepEqual(result.messages[0]?.content, [{ type: 'text', text: 'Which item ID?' }]);
});

test('model failure and reused tool call IDs stop as failed without dispatching', async () => {
  const failure = { code: 'rate_limited', message: 'slow down (Resets in 12m)', retryable: true } as const;
  const failed = await run(harness([{ ok: false, error: failure, usage: { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } }],
    new StubMcp(() => assert.fail('no dispatch')), { deps: { retryDelaysMs: [] } }));
  assert.deepEqual([failed.status, failed.reason], ['failed', 'model_failure']);
  assert.deepEqual(failed.modelFailure, failure);
  const noticeText = failed.messages.at(-1)?.content[0];
  assert.ok(noticeText?.type === 'text' && /Kuota atau batas pemakaian token.*HTTP 429.*Resets in 12m/i.test(noticeText.text));
  const mcp = new StubMcp(() => success({ ok: true }));
  const reused = await run(harness([callsOf(['c1', 'lookup']), callsOf(['c1', 'lookup']), callsOf(['c1', 'lookup']), callsOf(['c1', 'lookup'])], mcp));
  assert.deepEqual([reused.status, reused.reason], ['failed', 'invalid_model_response']);
  assert.equal(mcp.calls.length, 1);
});

test('model call ceiling stops a runaway loop before an extra model call', async () => {
  const mcp = new StubMcp(() => success({ ok: true }));
  const h = harness([callsOf(['c1', 'lookup']), callsOf(['c2', 'lookup']), finalText('never')], mcp, { input: { maxModelCalls: 2 } });
  const result = await run(h);
  assert.deepEqual([result.status, result.reason, result.modelCalls], ['failed', 'model_call_limit', 2]);
  assert.equal(h.model.remaining, 1);
  for (const value of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(run(harness([], mcp, { input: { maxModelCalls: value } })), RangeError);
  }
});

test('an expired deadline stops before calling the model', async () => {
  const h = harness([finalText('late')], new StubMcp(() => assert.fail('no dispatch')));
  const result = await run({ ...h, input: { ...h.input, deadlineAt: h.deps.clock.now() } });
  assert.deepEqual([result.status, result.reason, result.modelCalls], ['failed', 'deadline_exceeded', 0]);
  assert.equal(h.model.requests.length, 0);
});

test('events are ordered: model start/finish, assistant append, dispatch intent, report, result, stop', async () => {
  const h = harness([callsOf(['c1', 'lookup']), finalText('ok')], new StubMcp(() => success({ ok: true })));
  await run(h);
  assert.deepEqual(h.events.map(event => event.type), [
    'model_call_started', 'model_call_finished', 'message_appended', 'tool_call_dispatching',
    'tool_call_reported', 'message_appended', 'batch_finished', 'model_call_started', 'model_call_finished',
    'message_appended', 'run_stopped',
  ]);
  assert.ok(h.events.every(event => Object.isFrozen(event)));
});

test('identical scripts produce identical results and events (deterministic IDs and order)', async () => {
  const frames = () => [callsOf(['c1', 'lookup', { id: 'item-1' }]), finalText('Stock: 5')];
  const first = harness(frames(), new StubMcp(() => success({ stock: 5 })));
  const second = harness(frames(), new StubMcp(() => success({ stock: 5 })));
  assert.deepEqual(await run(first), await run(second));
  assert.deepEqual(first.events, second.events);
});
