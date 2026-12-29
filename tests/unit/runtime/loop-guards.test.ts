import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { finalAnswerStop } from '../../../src/agent/runtime/outcome.js';
import type { OutcomeVerifier } from '../../../src/agent/runtime/verification.js';
import { callsOf, finalText, harness, run, runtimeTool, StubMcp, success, toolError } from './harness.js';

const saved = finalText('SAVED');
const request = callsOf(['id1', 'save', { id: 'A' }]);
const verifyOutcome: OutcomeVerifier = evidence => evidence.some(({ tool, call, result }) =>
  tool.name === 'save' && call.arguments['id'] === 'A' && result.content.some(b =>
    b.type === 'json' && JSON.stringify(b.data) === JSON.stringify({ receipt: 'A' })));
const input = { verifyOutcome };
const read = callsOf(['get1', 'lookup', { limit: 10 }]);
const repeat = callsOf(['get2', 'lookup', { limit: 20 }]);
const tool = runtimeTool('lookup', 'lookup', true);
const empty = () => success({ items: [], hasMore: false });
const exhausted = { tools: [tool], exhaustedRead: () => 'No matches.' };

for (const [name, frames] of [
  ['no dispatch', [saved]], ['read alone', [read, saved]],
  ['receipt for another object', [request, saved]], ['write to another target', [callsOf(['id1', 'save', { id: 'B' }]), saved]],
] as const) {
  test('unverified outcome never publishes a final claim: ' + name, async () => {
    const mcp = new StubMcp(() => success({ receipt: name === 'receipt for another object' ? 'B' : 'A' }));
    const h = harness(frames, mcp, { input });
    const r = await run(h);
    assert.equal(r.status, 'partial');
    assert.equal(r.reason, 'unverified_outcome');
    assert.doesNotMatch(JSON.stringify(h.events), /SAVED/);
    assert.equal(mcp.calls.length, frames.length - 1);
    const afterCrash = JSON.parse(JSON.stringify(r.messages.at(-1)));
    assert.deepEqual(finalAnswerStop(r.toolCalls, afterCrash, r.messages), { status: 'partial', reason: r.reason });
  });
}

test('a bound receipt keeps the final answer with no extra call', async () => {
  const mcp = new StubMcp(() => success({ receipt: 'A' }));
  const h = harness([request, saved], mcp, { input });
  const r = await run(h);
  assert.equal(r.status, 'completed');
  assert.equal(r.modelCalls, 2);
  assert.equal(mcp.calls.length, 1);
  assert.match(JSON.stringify(r.messages.at(-1)), /SAVED/);
  const history = { ...h.input.history, messages: [...h.input.history.messages, ...r.messages] };
  const next = await run(harness([saved], mcp, { input: { ...input, history } }));
  assert.equal(next.reason, 'unverified_outcome', 'previous-run evidence cannot satisfy a new run');
});

test('exceptions fail closed and failure status is preserved even on a fluent answer', async () => {
  const h = harness([request, saved], new StubMcp(empty), { input: { verifyOutcome: () => { throw new Error('private'); } } });
  assert.equal((await run(h)).reason, 'unverified_outcome');
  assert.doesNotMatch(JSON.stringify(h.events), /private|SAVED/);
  const failed = await run(harness([request, saved], new StubMcp(() => toolError()), { input }));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'tool_failures');
  assert.doesNotMatch(JSON.stringify(failed.messages), /SAVED/);
});

test('no verifier leaves plain chat alone, approval pauses before verification', async () => {
  assert.equal((await run(harness([saved], new StubMcp(empty)))).status, 'completed');
  const mcp = new StubMcp(empty);
  const h = harness([request], mcp, { input, deps: { policy: { decide: () => 'requires_approval' } } });
  assert.equal((await run(h)).status, 'waiting_for_approval');
  assert.equal(mcp.calls.length, 0);
});

test('two identical host-certified reads with increasing limits settle without a third model call', async () => {
  const h = harness([read, repeat, finalText('EMPTY')], new StubMcp(empty), { input: exhausted });
  const r = await run(h);
  assert.equal(r.status, 'completed');
  assert.ok(h.model.requests[0]!.tools.length > 0);
  assert.ok(h.model.requests[1]!.tools.length > 0);
  assert.equal(r.modelCalls, 2);
  assert.equal(r.toolCalls.length, 2);
  assert.match(JSON.stringify(r.messages.at(-1)), /No matches/);
  assert.equal(h.events.filter(e => e.type === 'message_appended' && e.decision === 'host_final').length, 1);
});

test('a new user request at host finalization is processed before stopping', async () => {
  let turn = 0;
  const h = harness([read, repeat, finalText('new task')], new StubMcp(empty), {
    input: exhausted, deps: { steering: { take: async () => ++turn === 4
      ? [{ id: parseId('message', 'steer2'), role: 'user', content: [{ type: 'text', text: 'new request' }] }] : [] } },
  });
  const r = await run(h);
  assert.equal(r.modelCalls, 3);
  assert.match(JSON.stringify(r.messages.at(-1)), /new task/);
});

test('polling, pages, write goals and broken detectors preserve tools', async () => {
  for (const options of [
    { exhaustedRead: () => undefined }, { exhaustedRead: () => { throw new Error(); } },
    { verifyOutcome }, { tools: [runtimeTool('lookup')] },
  ]) {
    const h = harness([read, repeat, finalText('ok')], new StubMcp(empty), { input: { ...exhausted, ...options } });
    await run(h);
    assert.ok(h.model.requests[2]!.tools.length > 0);
  }
});

test('changing a filter, page or result remains productive', async () => {
  for (const args of [{ limit: 20, page: 2 }, { limit: 20, q: 'other' }, { limit: 5 }, { limit: 20 }]) {
    let count = 0;
    const mcp = new StubMcp(() => ++count === 2 && Object.keys(args).length === 1 && args.limit === 20 ? success({ items: [1] }) : empty());
    const h = harness([read, callsOf(['get2', 'lookup', args]), finalText('ok')], mcp, { input: exhausted });
    await run(h);
    assert.ok(h.model.requests[2]!.tools.length > 0);
  }
});

test('failed reads, batches and user steering never trigger terminal search', async () => {
  const batch = callsOf(['get1', 'lookup'], ['get2', 'lookup']);
  for (const [frame, failed, steer] of [[read, true, false], [batch, false, false], [read, false, true]] as const) {
    let turn = 0;
    const h = harness([frame, callsOf(['last', 'lookup', { limit: 20 }]), finalText('ok')], new StubMcp(() => failed ? toolError() : empty()), {
      input: exhausted, deps: { steering: { take: async () => steer && ++turn === 2
        ? [{ id: parseId('message', 'steer1'), role: 'user', content: [{ type: 'text', text: 'more' }] }] : [] } },
    });
    await run(h);
    assert.ok(h.model.requests[2]!.tools.length > 0);
  }
});
