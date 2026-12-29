import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { APPROVAL_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/approval-schema.js';
import { SqliteApprovalStore } from '../../../src/adapters/persistence/sqlite/approval-store.js';
import { SqliteCheckpointReader } from '../../../src/adapters/persistence/sqlite/checkpoint-reader.js';
import { JOURNAL_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/journal-schema.js';
import { MESSAGE_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/message-schema.js';
import { SqliteMessageStore } from '../../../src/adapters/persistence/sqlite/message-store.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { RUN_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/run-schema.js';
import { SqliteConversationStore, SqliteRunStore } from '../../../src/adapters/persistence/sqlite/run-store.js';
import { createSqliteDurableRunDriver } from '../../../src/bootstrap/durable-sqlite.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import type { ModelResult } from '../../../src/contracts/models/gateway.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { ScriptedModel } from '../../support/agent/scripted-model.js';
import { acceptAll, callsOf, finalText, StubMcp, success } from '../../unit/runtime/harness.js';
import { clock, ids } from '../postgres/durable-fixtures.js';
import { owner } from '../postgres/fixtures.js';
import { eventPayload } from '../../../src/application/events/payload.js';
import type { ReplayItem } from '../../../src/contracts/events/replay.js';
import { runView } from '../../../src/application/api/projection.js';
import { TOOL_SEARCH_NAME } from '../../../src/contracts/discovery/state.js';

const conversationId = parseId('conversation', 'conv-e2e');
const runId = parseId('run', 'run-e2e');
const tool = { connectionId: parseId('mcp_connection', 'conn'), serverId: parseId('mcp_server', 'server'), name: 'lookup', definitionVersion: 'v1' };

function driver(pool: SqlitePool, frames: readonly ModelResult[], active = 'first') {
  const model = new ScriptedModel(frames.map(result => ({ result })), clock);
  const mcp = new StubMcp(() => success({ done: true }));
  const runner = createSqliteDurableRunDriver(pool, { model, mcp, clock, ids, validator: acceptAll,
    policy: { decide: () => 'requires_approval' }, provider: 'scripted', leaseMs: 3000, heartbeatMs: 300,
    resolveRunModel: pinned => ({ provider: pinned?.provider ?? active, model: pinned?.model ?? active, gateway: model }),
    configure: async scope => ({ model: active, maxModelCalls: 8, maxOutputTokens: 100, limits: { maxDurationMs: 15000 },
      tools: [{ alias: 'lookup', context: { scope, connection: { id: tool.connectionId, serverId: tool.serverId } },
        definition: { ref: tool, inputSchema: { type: 'object' } } }] }) });
  return { runner, mcp };
}

async function setup(pool: SqlitePool) {
  await pool.migrate(RUN_SPIKE_SCHEMA + MESSAGE_SPIKE_SCHEMA + APPROVAL_SPIKE_SCHEMA + JOURNAL_SPIKE_SCHEMA);
  const at = clock.now();
  await pool.query(`INSERT INTO viper_engine.mcp_servers (id,app_id,tenant_key,transport,endpoint_ref,created_at_ms,updated_at_ms)
    VALUES ('server','app-a','','stdio','ref:test',?,?)`, [at, at]);
  await pool.query(`INSERT INTO viper_engine.mcp_connections (id,server_id,actor_id,app_id,tenant_key,auth_state,created_at_ms,updated_at_ms)
    VALUES ('conn','server','actor-a','app-a','','ready',?,?)`, [at, at]);
  assert.ok((await new SqliteConversationStore(pool).create(owner, { id: conversationId, at })).ok);
  assert.ok((await new SqliteRunStore(pool).create(owner, { id: runId, conversationId, at, events: [] })).ok);
  assert.ok((await new SqliteMessageStore(pool).append(owner, conversationId, { at, expectedRevision: 1,
    messages: [parseMessage({ id: 'prompt', role: 'user', content: [{ type: 'text', text: 'Look it up' }] })] })).ok);
}

for (const mode of ['receipt', 'exhausted'] as const) {
  test('durable run persists the verified outcome boundary: ' + mode, async () => {
    const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-guards-'));
    const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
    try {
      await setup(pool);
      const proof = mode === 'receipt';
      const frames = proof ? [finalText('SAVED')] : [
        callsOf(['first', 'lookup', { limit: 10 }]), callsOf(['second', 'lookup', { limit: 20 }]),
      ];
      const model = new ScriptedModel(frames.map(result => ({ result })), clock);
      const mcp = new StubMcp(() => success({ items: [], hasMore: false }));
      const runner = createSqliteDurableRunDriver(pool, {
        model, mcp, clock, ids, validator: acceptAll, provider: 'scripted', policy: { decide: () => 'execute' },
        configure: async scope => ({ model: 'fixture', maxModelCalls: 6, maxOutputTokens: 100,
          ...(proof ? { verifyOutcome: () => false } : { exhaustedRead: () => 'No matches.' }),
          tools: [{ alias: 'lookup', context: { scope, connection: { id: tool.connectionId, serverId: tool.serverId } },
            definition: { ref: tool, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } } }] }),
      });
      const result = await runner.runOnce('worker-guard');
      assert.equal(result.kind === 'settled' && result.reason, proof ? 'unverified_outcome' : 'final_answer');
      const saved = await new SqliteCheckpointReader(pool).load(owner, runId);
      assert.ok(saved.ok);
      assert.equal(saved.value.run.status, proof ? 'partial' : 'completed');
      assert.equal(saved.value.execution?.state['modelCalls'], frames.length);
      assert.match(JSON.stringify(saved.value.history.at(-1)), proof ? /unverified_outcome/ : /No matches/);
      assert.doesNotMatch(JSON.stringify(saved.value.history), /SAVED/);
      assert.equal(mcp.calls.length, proof ? 0 : 2);
      assert.deepEqual(await runner.runOnce('worker-next'), { kind: 'idle' });
    } finally {
      await pool.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('durable worker pauses for approval and runs the approved call exactly once after reopening SQLite', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-durable-'));
  const engine = path.join(dir, 'engine.db');
  const pool = new SqlitePool({ engine });
  try {
    await setup(pool);
    const args = { count: 5 };
    const first = driver(pool, [callsOf(['approved-call', 'lookup', args])]);
    const paused = await first.runner.runOnce('worker-first');
    assert.equal(paused.kind, 'settled');
    assert.equal(paused.kind === 'settled' && paused.status, 'waiting_for_approval');
    assert.equal(first.mcp.calls.length, 0);
    await pool.end();

    const reopened = new SqlitePool({ engine });
    try {
      const checkpoint = new SqliteCheckpointReader(reopened);
      const saved = await checkpoint.load(owner, runId);
      assert.ok(saved.ok);
      assert.equal(saved.value.execution?.state['provider'], 'first');
      assert.equal(saved.value.execution?.state['model'], 'first');
      const approval = saved.value.approvals[0];
      assert.ok(approval);
      assert.ok((await new SqliteApprovalStore(reopened).decide(owner, approval.id, {
        to: 'accepted', expectedRevision: approval.revision, at: clock.now(), events: [],
      })).ok);
      assert.ok((await new SqliteRunStore(reopened).wake(owner, runId, {
        expectedRevision: saved.value.run.revision, at: clock.now(), events: [],
      })).ok);
      const next = driver(reopened, [finalText('Done')], 'second');
      const completed = await next.runner.runOnce('worker-second');
      assert.equal(completed.kind === 'settled' && completed.status, 'completed');
      assert.deepEqual(next.mcp.calls.map(call => call.arguments), [args]);
      assert.deepEqual(await next.runner.runOnce('worker-third'), { kind: 'idle' });
      const final = await checkpoint.load(owner, runId);
      assert.ok(final.ok);
      assert.equal(final.value.execution?.state['provider'], 'first');
      assert.equal(final.value.execution?.state['model'], 'first');
      assert.equal(final.value.approvals[0]?.status, 'consumed');
      assert.equal(final.value.toolCalls[0]?.attempts, 1);
    } finally { await reopened.end(); }
  } finally {
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a slow approved call does not expire the next approved call of the same batch', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-slow-batch-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await setup(pool);
    const ttl = 1000;
    const model = new ScriptedModel([callsOf(['slow', 'lookup', { count: 1 }], ['next', 'lookup', { count: 2 }]), finalText('Done')]
      .map(result => ({ result })), clock);
    const mcp = new StubMcp(async request => {
      if (request.toolCallId === 'slow') await new Promise(resolve => setTimeout(resolve, ttl + 500));
      return success({ done: true });
    });
    const runner = createSqliteDurableRunDriver(pool, { model, mcp, clock, ids, validator: acceptAll, approvalTtlMs: ttl,
      policy: { decide: () => 'requires_approval' }, provider: 'scripted', leaseMs: 3000, heartbeatMs: 300,
      configure: async scope => ({ model: 'first', maxModelCalls: 8, maxOutputTokens: 100, limits: { maxDurationMs: 15000 },
        tools: [{ alias: 'lookup', context: { scope, connection: { id: tool.connectionId, serverId: tool.serverId } },
          definition: { ref: tool, inputSchema: { type: 'object' } } }] }) });
    await runner.runOnce('worker-pause');
    const checkpoint = new SqliteCheckpointReader(pool);
    const saved = await checkpoint.load(owner, runId);
    assert.ok(saved.ok);
    assert.equal(saved.value.approvals.length, 2);
    for (const approval of saved.value.approvals) assert.ok((await new SqliteApprovalStore(pool).decide(owner, approval.id, {
      to: 'accepted', expectedRevision: approval.revision, at: clock.now(), events: [] })).ok);
    assert.ok((await new SqliteRunStore(pool).wake(owner, runId, { expectedRevision: saved.value.run.revision, at: clock.now(), events: [] })).ok);
    const completed = await runner.runOnce('worker-resume');
    assert.equal(completed.kind === 'settled' && completed.status, 'completed');
    assert.deepEqual(mcp.calls.map(call => call.toolCallId), ['slow', 'next']);
    const final = await checkpoint.load(owner, runId);
    assert.ok(final.ok);
    assert.ok(final.value.approvals.every(approval => approval.status === 'consumed' && approval.expiresAt < clock.now()));
  } finally {
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('provider authentication failure survives worker execution and SQLite reopen for public replay', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-provider-'));
  const engine = path.join(dir, 'engine.db');
  const pool = new SqlitePool({ engine });
  try {
    await setup(pool);
    const failed: ModelResult = { ok: false, error: { code: 'authentication_required', message: 'private secret fixture', retryable: false },
      usage: { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } };
    const worker = driver(pool, [failed]);
    const result = await worker.runner.runOnce('provider-worker');
    assert.ok(result.kind === 'settled' && result.status === 'failed');
    await pool.end();
    const reopened = new SqlitePool({ engine });
    try {
      const rows = await reopened.query(`SELECT payload FROM viper_engine.run_events WHERE run_id = ? AND type = 'run.failed'`, [runId]);
      const row = rows.rows[0] as { payload: string } | undefined;
      const payload = JSON.parse(String(row?.payload));
      assert.equal(payload.modelFailureCode, 'authentication_required');
      const publicEvent = eventPayload({ event: { type: 'run.failed', payload } } as unknown as ReplayItem);
      assert.deepEqual(publicEvent.reason, { code: 'AUTHENTICATION_REQUIRED', message: 'Model provider request failed' });
      assert.doesNotMatch(JSON.stringify(publicEvent), /private secret fixture/);
      const checkpoint = await new SqliteCheckpointReader(reopened).load(owner, runId);
      assert.ok(checkpoint.ok);
      const snapshot = runView(owner, checkpoint.value, { issue: () => 'cursor', read: () => '0' });
      assert.deepEqual(snapshot.reason, publicEvent.reason);
    } finally { await reopened.end(); }
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});

test('SQLite checkpoint inherits exact active discovery snapshot across runs in the same conversation only', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-inherit-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await setup(pool);
    const run2Id = parseId('run', 'run-inherit-2');
    const otherConv = parseId('conversation', 'conv-isolated');
    const otherRun = parseId('run', 'run-isolated');
    const extraRef = { ...tool, name: 'extra' };
    const frames: ModelResult[] = [
      callsOf(['s1', TOOL_SEARCH_NAME, { query: 'lookup' }]), callsOf(['s2', TOOL_SEARCH_NAME, { query: 'extra' }]),
      callsOf(['c1', 'extra']), finalText('Run 1 done'),
      finalText('Run 2 done'), finalText('Other done'),
    ];
    const model = new ScriptedModel(frames.map(result => ({ result })), clock);
    const runner = createSqliteDurableRunDriver(pool, { model, mcp: new StubMcp(() => success({})), clock, ids, validator: acceptAll,
      policy: { decide: () => 'execute' }, provider: 'scripted', leaseMs: 3000, heartbeatMs: 300,
      configure: async scope => ({ model: 'scripted-test', maxModelCalls: 8, maxOutputTokens: 100, limits: { maxDurationMs: 15000 },
        toolDiscovery: { mode: 'on' }, tools: [
          { alias: 'extra', context: { scope, connection: { id: tool.connectionId, serverId: tool.serverId } }, definition: { ref: extraRef, inputSchema: { type: 'object' } } },
          { alias: 'lookup', context: { scope, connection: { id: tool.connectionId, serverId: tool.serverId } }, definition: { ref: tool, inputSchema: { type: 'object' } } },
        ] }) });
    await runner.runOnce('w1');
    assert.ok((await new SqliteRunStore(pool).create(owner, { id: run2Id, conversationId, at: clock.now(), events: [] })).ok);
    assert.ok((await new SqliteMessageStore(pool).append(owner, conversationId, { at: clock.now(), expectedRevision: 5,
      messages: [parseMessage({ id: 'p2', role: 'user', content: [{ type: 'text', text: 'Next' }] })] })).ok);
    await runner.runOnce('w2');
    assert.deepEqual(model.requests[4]?.tools.map(t => t.name).slice(0, 3), [TOOL_SEARCH_NAME, 'lookup', 'extra'],
      'exact activation order [lookup, extra] survives even though lookup was never called and catalog lists extra first');
    await new SqliteConversationStore(pool).create(owner, { id: otherConv, at: clock.now() });
    await new SqliteRunStore(pool).create(owner, { id: otherRun, conversationId: otherConv, at: clock.now(), events: [] });
    await new SqliteMessageStore(pool).append(owner, otherConv, { at: clock.now(), expectedRevision: 1,
      messages: [parseMessage({ id: 'p3', role: 'user', content: [{ type: 'text', text: 'Isolated' }] })] });
    await runner.runOnce('w3');
    assert.deepEqual(model.requests[5]?.tools.map(t => t.name).slice(0, 1), [TOOL_SEARCH_NAME]);
    assert.equal(model.requests[5]?.tools.some(t => t.name === 'lookup' || t.name === 'extra'), false);
    const run2Empty = parseId('run', 'run-empty-mid');
    const run3Id = parseId('run', 'run-inherit-3');
    await pool.query(`INSERT INTO viper_engine.runs (id,actor_id,app_id,tenant_key,conversation_id,status,created_at_ms,updated_at_ms)
      VALUES (?, 'actor-a', 'app-a', '', ?, 'failed', ?, ?)`, [run2Empty, conversationId, clock.now() + 1, clock.now() + 1]);
    await pool.query(`INSERT INTO viper_engine.runtime_checkpoints (run_id,actor_id,app_id,tenant_key,revision,state)
      VALUES (?, 'actor-a', 'app-a', '', 1, '{"version":1,"phase":"model","model":"m","maxModelCalls":1,"maxOutputTokens":1,"limits":{"maxDurationMs":1000,"maxSteps":1,"maxToolCalls":1,"maxRepeatedToolCalls":1,"maxTotalTokens":1000,"maxModelOutputBytes":1000,"maxToolOutputBytes":1000},"deadlineAt":9999999999999,"budget":{"steps":0,"toolCalls":0,"corrections":0,"modelOutputBytes":0,"toolOutputBytes":0,"repeated":[],"calls":[],"uncertain":[]},"modelCalls":0,"reports":[],"stepIndex":0,"modelPending":false}')`,
    [run2Empty]);
    assert.ok((await new SqliteRunStore(pool).create(owner, { id: run3Id, conversationId, at: clock.now() + 2, events: [] })).ok);
    const cp3 = await new SqliteCheckpointReader(pool).load(owner, run3Id);
    assert.ok(cp3.ok);
    assert.deepEqual(cp3.value.inheritedTools, ['lookup', 'extra'], 'skips an early-failed run lacking toolDiscovery');
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});

test('durable checkpoint preserves output_limit retry count and 4x output boost across resume', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-recovery-'));
  const engine = path.join(dir, 'engine.db');
  const pool = new SqlitePool({ engine });
  const cutOff: ModelResult = { ok: false, error: { code: 'output_limit', message: 'cut off', retryable: false },
    usage: { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } };
  try {
    await setup(pool);
    const shutdown = new AbortController();
    const m1 = new ScriptedModel([{ result: cutOff }, { result: cutOff }], clock);
    const r1 = createSqliteDurableRunDriver(pool, { model: m1, mcp: new StubMcp(() => success({})), clock, ids, validator: acceptAll,
      policy: { decide: () => 'execute' }, provider: 'scripted', leaseMs: 3000, heartbeatMs: 300,
      onEvent: event => { if (event.type === 'model_recovery_updated' && event.recovery?.outputRetries === 2) shutdown.abort(); },
      configure: async () => ({ model: 'scripted', maxModelCalls: 8, maxOutputTokens: 512, limits: { maxDurationMs: 15000 }, tools: [] }) });
    const first = await r1.runOnce('worker-1', shutdown.signal);
    assert.equal(first.kind, 'yielded');
    assert.deepEqual(m1.requests.map(req => req.maxOutputTokens), [512, 1024]);
    await pool.end();

    const reopened = new SqlitePool({ engine });
    try {
      const m2 = new ScriptedModel([{ result: cutOff }, { result: finalText('must not retry 3rd time') }], clock);
      const r2 = createSqliteDurableRunDriver(reopened, { model: m2, mcp: new StubMcp(() => success({})), clock, ids, validator: acceptAll,
        policy: { decide: () => 'execute' }, provider: 'scripted', leaseMs: 3000, heartbeatMs: 300,
        configure: async () => ({ model: 'scripted', maxModelCalls: 8, maxOutputTokens: 512, limits: { maxDurationMs: 15000 }, tools: [] }) });
      const second = await r2.runOnce('worker-2');
      assert.deepEqual(second, { kind: 'settled', runId, status: 'failed', reason: 'model_failure' });
      assert.equal(m2.requests.length, 1, 'exhausted output retries are not re-granted after resume');
      assert.equal(m2.requests[0]?.maxOutputTokens, 2048, '4x boosted output allowance survives checkpoint round-trip');
    } finally { await reopened.end(); }
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});

/** Every call needs approval; the first dispatch is lost (timeout), so the run is delivered again after an `unknown` outcome. */
async function afterLostCall(second: { readonly count: number }, frames: readonly ModelResult[]) {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-unknown-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await setup(pool);
    const reader = new SqliteCheckpointReader(pool);
    const model = new ScriptedModel([callsOf(['lost', 'lookup', { count: 1 }]), callsOf(['next', 'lookup', second]), ...frames].map(result => ({ result })), clock);
    const mcp = new StubMcp(call => {
      if (Reflect.get(Object(call.arguments), 'count') === 1) throw new Error('timeout after dispatch');
      return success({ done: true });
    });
    const runner = createSqliteDurableRunDriver(pool, { model, mcp, clock, ids, validator: acceptAll,
      policy: { decide: () => 'requires_approval' }, provider: 'scripted', leaseMs: 3000, heartbeatMs: 300,
      configure: async scope => ({ model: 'scripted-test', maxModelCalls: 8, maxOutputTokens: 100, limits: { maxDurationMs: 15000 },
        tools: [{ alias: 'lookup', context: { scope, connection: { id: tool.connectionId, serverId: tool.serverId } },
          definition: { ref: tool, inputSchema: { type: 'object' } } }] }) });
    let result = await runner.runOnce('unknown-worker');
    for (let turn = 0; turn < 2 && result.kind === 'settled' && result.status === 'waiting_for_approval'; turn++) {
      const saved = await reader.load(owner, runId);
      assert.ok(saved.ok);
      const approval = saved.value.approvals.find(item => item.status === 'pending');
      assert.ok(approval);
      assert.ok((await new SqliteApprovalStore(pool).decide(owner, approval.id, { to: 'accepted', expectedRevision: approval.revision, at: clock.now(), events: [] })).ok);
      assert.ok((await new SqliteRunStore(pool).wake(owner, runId, { expectedRevision: saved.value.run.revision, at: clock.now(), events: [] })).ok);
      result = await runner.runOnce('unknown-worker');
    }
    const final = await reader.load(owner, runId);
    assert.ok(final.ok);
    return { result, calls: mcp.calls.map(call => call.arguments), last: final.value.history.at(-1) };
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
}

test('a run whose tool outcome was unknown still answers after a later approval, and ends partial', async () => {
  const { result, calls, last } = await afterLostCall({ count: 2 }, [finalText('Checked the state instead')]);
  assert.deepEqual(calls, [{ count: 1 }, { count: 2 }]);
  assert.equal(last?.role, 'assistant');
  assert.deepEqual(last?.content, [{ type: 'text', text: 'Checked the state instead' }]);
  assert.ok(result.kind === 'settled');
  assert.deepEqual([result.status, result.reason], ['partial', 'unknown_outcome']);
});

/** The worker loses the run while a call is out; a second worker takes over. */
async function afterCutOffCall(proceed: boolean | undefined, frames: readonly ModelResult[]) {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-cutoff-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await setup(pool);
    const shutdown = new AbortController(); const asked: unknown[] = [];
    const mcp = new StubMcp(call => {
      if (Reflect.get(Object(call.arguments), 'count') === 1) { shutdown.abort(); throw new Error('worker gone'); }
      return success({ done: true });
    });
    const worker = (results: readonly ModelResult[]) => {
      const model = new ScriptedModel(results.map(result => ({ result })), clock);
      return { model, runner: createSqliteDurableRunDriver(pool, { model, mcp, clock, ids, validator: acceptAll,
        policy: { decide: () => 'execute' }, provider: 'scripted', leaseMs: 3000, heartbeatMs: 300,
        ...(proceed === undefined ? {} : { continueAfterUnknown: (ref, args) => { asked.push([ref.name, args]); return proceed; } }),
        configure: async scope => ({ model: 'scripted-test', maxModelCalls: 8, maxOutputTokens: 100, limits: { maxDurationMs: 15000 },
          tools: [{ alias: 'lookup', context: { scope, connection: { id: tool.connectionId, serverId: tool.serverId } },
            definition: { ref: tool, inputSchema: { type: 'object' } } }] }) }) };
    };
    const first = await worker([callsOf(['lost', 'lookup', { count: 1 }])]).runner.runOnce('worker-1', shutdown.signal);
    assert.equal(first.kind, 'yielded');
    const second = worker(frames);
    const result = await second.runner.runOnce('worker-2');
    const final = await new SqliteCheckpointReader(pool).load(owner, runId);
    assert.ok(final.ok);
    return { result, asked, requests: second.model.requests.length, calls: mcp.calls.map(call => call.arguments), history: final.value.history };
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
}

test('a run cut off during an ordinary call goes on, told that the outcome is unknown, without repeating the call', async () => {
  const { result, asked, calls, history } = await afterCutOffCall(true, [callsOf(['check', 'lookup', { count: 2 }]), finalText('Checked first, then finished')]);
  assert.deepEqual(asked, [['lookup', { count: 1 }]]);
  assert.deepEqual(calls, [{ count: 1 }, { count: 2 }]);
  assert.equal(history.filter(message => message.role === 'tool' && message.outcome === 'unknown').length, 1);
  assert.deepEqual(history.at(-1)?.content, [{ type: 'text', text: 'Checked first, then finished' }]);
  assert.ok(result.kind === 'settled' && result.reason === 'unknown_outcome');
});

test('a cut-off call that the model proposes again is still not dispatched', async () => {
  const { calls } = await afterCutOffCall(true, [callsOf(['again', 'lookup', { count: 1 }]), finalText('Not repeated')]);
  assert.deepEqual(calls, [{ count: 1 }]);
});

test('a run cut off during a risky call, or on a host without the rule, stops without asking the model', async () => {
  for (const proceed of [false, undefined]) {
    const { result, calls, requests } = await afterCutOffCall(proceed, [finalText('must not be reached')]);
    assert.ok(result.kind === 'settled');
    assert.deepEqual([result.status, result.reason, requests, calls.length], ['partial', 'unknown_outcome', 0, 1]);
  }
});

test('the same call with an unknown outcome is not dispatched again after an approval', async () => {
  const { result, calls } = await afterLostCall({ count: 1 }, [finalText('Not reached or not repeated')]);
  assert.deepEqual(calls, [{ count: 1 }]);
  assert.ok(result.kind === 'settled');
  assert.deepEqual([result.status, result.reason], ['partial', 'unknown_outcome']);
});
