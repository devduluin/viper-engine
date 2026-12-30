import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentRunSession } from '../../../src/application/runs/session.js';
import type { AgentPort, AgentView } from '../../../src/agent/runtime/agent-port.js';
import { assertMessageHistory } from '../../../src/contracts/messages/history.js';
import { callsOf, finalText, harness, run, StubMcp, success } from './harness.js';

function fakeAgents(openOnWait = 0): { agents: AgentPort; spawned: string[]; waited: string[] } {
  const spawned: string[] = [];
  const waited: string[] = [];
  const view = (key: string): AgentView => ({ id: `run-${key}`, key, profile: 'explorer', status: 'queued' });
  const agents: AgentPort = {
    profiles: [{ name: 'explorer', description: 'Reads workspace code' }],
    spawn: async input => { spawned.push(input.key); return view(input.key); },
    status: async () => spawned.map(view),
    wait: async target => {
      waited.push(Array.isArray(target) ? target.join(',') : String(target));
      return { settled: [], open: openOnWait };
    },
    cancel: async () => [],
    awaitedReports: async () => [],
  };
  return { agents, spawned, waited };
}

function memoryPort(hits: string[]) {
  return {
    search: async (_scope: unknown, query: string) => {
      hits.push(query);
      return { schemaVersion: 1 as const, items: [], hasMore: false };
    },
    revise: async (_scope: unknown, _conversationId: string, input: { noteId: string }) => ({
      schemaVersion: 1 as const, noteId: input.noteId, revision: 2, status: 'deleted' as const, trust: 'user_asserted' as const,
      createdAt: 1, updatedAt: 2 }),
  };
}

test('hybrid batch executes MCP, agent_spawn, and memory_suggest in one step without rejecting progress_update', async () => {
  const mcp = new StubMcp(req => success({ updated: req.tool.name }));
  const { agents, spawned } = fakeAgents();
  const memoryHits: string[] = [];
  const h = harness(
    [
      callsOf(
        ['c1', 'lookup', { id: 'progress_update' }],
        ['c2', 'agent_spawn', { key: 'audit', profile: 'explorer', task: 'Inspect configuration files cleanly.' }],
        ['c3', 'viper_memory_suggest', { text: 'Gunakan ringkasan singkat', reason: 'Diminta user' }],
      ),
      finalText('Selesai semua'),
    ],
    mcp,
    { deps: { agents, userMemory: memoryPort(memoryHits) } },
  );

  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.deepEqual(mcp.calls.map(c => c.toolCallId), ['c1']);
  assert.deepEqual(spawned, ['audit']);
  const toolResults = result.messages.filter(m => m.role === 'tool');
  assert.equal(toolResults.length, 3);
  assert.ok(toolResults.every(m => m.role === 'tool' && m.outcome === 'success'));
  assert.ok(!JSON.stringify(toolResults).includes('Call this tool separately'));
  assertMessageHistory([...h.input.history.messages, ...result.messages], { allowPendingToolCalls: false });
});

test('hybrid batch with agent_wait runs MCP first then parks as waiting_for_agents', async () => {
  const mcp = new StubMcp(req => success({ ok: req.tool.name }));
  const { agents, spawned, waited } = fakeAgents(1);
  const h = harness(
    [
      callsOf(
        ['c1', 'lookup', { project: 'viper-pro' }],
        ['c2', 'agent_spawn', { key: 'scan', profile: 'explorer', task: 'Scan logs for errors.' }],
        ['c3', 'agent_wait', { agents: 'all' }],
      ),
    ],
    mcp,
    { deps: { agents } },
  );

  const result = await run(h);
  assert.equal(result.status, 'waiting_for_agents');
  assert.equal(result.reason, 'agents_pending');
  assert.deepEqual(mcp.calls.map(c => c.toolCallId), ['c1']);
  assert.deepEqual(spawned, ['scan']);
  assert.deepEqual(waited, ['all']);
  assert.ok(h.events.some(event => event.type === 'batch_finished'));
  assertMessageHistory([...h.input.history.messages, ...result.messages], { allowPendingToolCalls: false });
});

test('hybrid batch with approval holds MCP without crashing AgentRunSession or running side effects prematurely', async () => {
  const mcp = new StubMcp(req => success({ saved: req.tool.name }));
  const { agents, spawned } = fakeAgents();
  const h = harness(
    [
      callsOf(
        ['c1', 'save', { data: 'ok' }],
        ['c2', 'agent_spawn', { key: 'post', profile: 'explorer', task: 'Follow up after save.' }],
      ),
      finalText('Semua beres'),
    ],
    mcp,
    {
      deps: {
        agents,
        policy: { decide: tool => (tool.definition.ref.name === 'save' ? 'requires_approval' : 'execute') },
      },
    },
  );

  const session = await AgentRunSession.start(h.input, { ...h.deps, refreshTools: async () => h.input.tools });
  let view = session.snapshot(h.input.scope);
  assert.equal(view.status, 'waiting_for_approval');
  assert.deepEqual(spawned, []);
  const approval = view.actions.find(a => a.kind === 'approval_required');
  assert.ok(approval && approval.kind === 'approval_required');

  view = await session.decideApproval(h.input.scope, {
    approvalId: approval.approvalId,
    expectedRevision: approval.revision,
    binding: approval.binding,
    decision: 'accept',
  });
  view = await session.resume(h.input.scope, view.revision);
  assert.equal(view.status, 'completed');
  assert.deepEqual(mcp.calls.map(c => c.toolCallId), ['c1']);
});

test('mixed native agent_spawn and viper_memory_search batch executes both without MCP', async () => {
  const mcp = new StubMcp(() => assert.fail('must not touch MCP'));
  const { agents, spawned } = fakeAgents();
  const memoryHits: string[] = [];
  const h = harness(
    [
      callsOf(
        ['c1', 'agent_spawn', { key: 'm', profile: 'explorer', task: 'Inspect configuration layout.' }],
        ['c2', 'viper_memory_search', { query: 'audit preferences' }],
      ),
      finalText('Done'),
    ],
    mcp,
    { deps: { agents, userMemory: memoryPort(memoryHits) } },
  );

  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.deepEqual(spawned, ['m']);
  assert.deepEqual(memoryHits, ['audit preferences']);
  assertMessageHistory([...h.input.history.messages, ...result.messages], { allowPendingToolCalls: false });
});

test('agent_wait followed by agent_cancel settles open === 0 without parking, and budget exceeded keeps history paired', async () => {
  const { agents } = fakeAgents(1);
  const cancellingAgents: AgentPort = {
    ...agents,
    cancel: async targets => targets.map(id => ({ id, key: id, profile: 'explorer', status: 'cancelled' })),
  };
  const cancelledFirst = harness(
    [
      callsOf(['w1', 'agent_wait', { agents: 'all' }], ['x1', 'agent_cancel', { agents: ['a'] }]),
      finalText('Cancelled cleanly'),
    ],
    new StubMcp(() => assert.fail('no MCP')),
    { deps: { agents: cancellingAgents } },
  );
  const completed = await run(cancelledFirst);
  assert.equal(completed.status, 'completed');
  assertMessageHistory([...cancelledFirst.input.history.messages, ...completed.messages], { allowPendingToolCalls: false });

  const blown = harness(
    [callsOf(['m1', 'viper_memory_search', { query: 'first' }], ['m2', 'viper_memory_search', { query: 'second' }])],
    new StubMcp(() => assert.fail('no MCP')),
    {
      input: { limits: { maxToolOutputBytes: 40 } },
      deps: { userMemory: memoryPort([]) },
    },
  );
  const limited = await run(blown);
  assert.equal(limited.reason, 'tool_output_limit');
  assertMessageHistory([...blown.input.history.messages, ...limited.messages], { allowPendingToolCalls: false });
});
