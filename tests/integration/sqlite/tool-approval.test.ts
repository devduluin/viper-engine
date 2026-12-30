import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APPROVAL_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/approval-schema.js';
import { SqliteApprovalStore } from '../../../src/adapters/persistence/sqlite/approval-store.js';
import { SqliteRunLeaseStore } from '../../../src/adapters/persistence/sqlite/lease-store.js';
import { SqliteMcpConnectionStore } from '../../../src/adapters/persistence/sqlite/mcp-connection-store.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { RUN_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/run-schema.js';
import { SqliteConversationStore, SqliteRunStore } from '../../../src/adapters/persistence/sqlite/run-store.js';
import { SqliteToolCallLedger } from '../../../src/adapters/persistence/sqlite/tool-call-ledger.js';
import { SqliteWorkerControl } from '../../../src/adapters/persistence/sqlite/worker-control.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { ACCEPTED_GRACE_MS, APPROVAL_ARGUMENTS_DIGEST, parseArgumentsDigest } from '../../../src/contracts/state/approval-state.js';
import { createFingerprint } from '../../../src/shared/fingerprints/fingerprint.js';
import { AT, digest, event, other, owner, proposalSnapshot } from '../postgres/fixtures.js';

const run = parseId('run', 'run-approval');
const conversation = parseId('conversation', 'conv-approval');
const call = parseId('tool_call', 'call-approval');
const approval = parseId('approval', 'approval-sqlite');
const step = parseId('step', 'step-approval');
const tool = { connectionId: parseId('mcp_connection', 'conn'), serverId: parseId('mcp_server', 'server'), name: 'lookup', definitionVersion: 'v1' };
const binding = { runId: run, toolCallId: call, tool, argumentsDigest: digest };
const code = (result: { ok: boolean; error?: { code: string } }) => result.ok ? 'ok' : result.error?.code;
const input = { id: approval, binding, ...proposalSnapshot, expiresAt: AT + 20_000, at: AT, events: [] };

async function setup(pool: SqlitePool) {
  let now = AT;
  const clock = () => now;
  await pool.migrate(RUN_SPIKE_SCHEMA);
  await pool.migrate(APPROVAL_SPIKE_SCHEMA);
  await pool.query(`INSERT INTO viper_engine.mcp_servers (id,app_id,tenant_key,transport,endpoint_ref,created_at_ms,updated_at_ms)
    VALUES ('server','app-a','','stdio','ref:test',?,?)`, [AT, AT]);
  for (const [id, actor] of [['conn', 'actor-a'], ['foreign', 'actor-b']]) {
    await pool.query(`INSERT INTO viper_engine.mcp_connections (id,server_id,actor_id,app_id,tenant_key,auth_state,created_at_ms,updated_at_ms)
      VALUES (?,'server',?,'app-a','','ready',?,?)`, [id, actor, AT, AT]);
  }
  const runs = new SqliteRunStore(pool, clock);
  const calls = new SqliteToolCallLedger(pool, clock);
  const approvals = new SqliteApprovalStore(pool, clock);
  assert.ok((await new SqliteConversationStore(pool).create(owner, { id: conversation, at: AT })).ok);
  const existing = event('tool.started');
  assert.ok((await runs.create(owner, { id: run, conversationId: conversation, at: AT, events: [existing] })).ok);
  assert.ok((await runs.transition(owner, run, { to: 'running', expectedRevision: 1, at: AT, events: [] })).ok);
  const proposal = { id: call, runId: run, stepId: step, tool, argumentsDigest: digest, requiresApproval: true, at: AT };
  assert.equal(code(await calls.propose(owner, { ...proposal, tool: { ...tool, connectionId: parseId('mcp_connection', 'foreign') } })), 'not_found');
  assert.ok((await calls.propose(owner, proposal)).ok);
  assert.ok((await calls.transition(owner, run, call, { to: 'awaiting_approval', expectedRevision: 1, at: AT, events: [] })).ok);
  return { calls, approvals, existing, leases: new SqliteRunLeaseStore(pool, clock), setNow: (at: number) => { now = at; } };
}

test('approval binds exact arguments and dispatch atomically, and checks access again', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    const { calls, approvals, existing } = await setup(pool);
    assert.equal(code(await approvals.propose(owner, { ...input, arguments: { id: 'wrong' } })), 'approval_mismatch');
    assert.ok((await approvals.propose(owner, input)).ok);
    assert.equal(code(await approvals.get(other, approval)), 'not_found');
    assert.ok((await approvals.decide(owner, approval, { to: 'accepted', expectedRevision: 1, at: AT, events: [] })).ok);
    assert.ok((await calls.transition(owner, run, call, { to: 'ready', expectedRevision: 2, at: AT, events: [] })).ok);
    assert.equal(code(await calls.transition(owner, run, call, { to: 'dispatching', expectedRevision: 3, at: AT, events: [] })), 'invalid_transition');
    const consume = { binding, expectedRevision: 2, toolCallExpectedRevision: 3, at: AT + 1, events: [] };
    const connections = new SqliteMcpConnectionStore(pool);
    assert.equal(code(await connections.get(other, tool.connectionId)), 'not_found');
    const suspended = await connections.markAuthenticationRequired(owner, tool.connectionId, AT);
    assert.ok(suspended.ok);
    assert.equal(suspended.value.authState, 'authentication_required');
    assert.equal(code(await approvals.consumeForDispatch(owner, approval, consume)), 'access_revoked');
    await pool.query("UPDATE viper_engine.mcp_connections SET auth_state = 'ready' WHERE id = 'conn'");
    await assert.rejects(approvals.consumeForDispatch(owner, approval, { ...consume, events: [existing] }), /UNIQUE/);
    const stillAccepted = await approvals.get(owner, approval);
    assert.ok(stillAccepted.ok && stillAccepted.value.status === 'accepted');
    assert.equal((await pool.query('SELECT * FROM viper_engine.tool_call_attempts')).rows.length, 0);
    const dispatched = await approvals.consumeForDispatch(owner, approval, consume);
    assert.ok(dispatched.ok && dispatched.value.toolCall.status === 'dispatching' && dispatched.value.approval.status === 'consumed');
    assert.equal(code(await approvals.consumeForDispatch(owner, approval, consume)), 'revision_conflict');
    const revoked = await connections.revoke(owner, tool.connectionId, AT + 1);
    assert.ok(revoked.ok);
    assert.equal(revoked.value.authState, 'revoked');
    assert.deepEqual(await connections.markAuthenticationRequired(owner, tool.connectionId, AT + 2), revoked);
  } finally { await pool.end(); }
});

test('a new lease reports in-flight calls and cannot redispatch an unknown result', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    const { calls, approvals, leases, setNow } = await setup(pool);
    assert.ok((await approvals.propose(owner, input)).ok);
    assert.ok((await approvals.decide(owner, approval, { to: 'accepted', expectedRevision: 1, at: AT, events: [] })).ok);
    const first = await leases.claimNext('first', AT, 1000);
    assert.ok(first);
    const base = { at: AT, events: [], lease: first.lease };
    assert.ok((await calls.transition(owner, run, call, { ...base, to: 'ready', expectedRevision: 2 })).ok);
    const start = { ...base, binding, expectedRevision: 2, toolCallExpectedRevision: 3 };
    assert.ok((await approvals.consumeForDispatch(owner, approval, start)).ok);
    setNow(AT + 1000);
    const next = await leases.claimNext('second', AT + 1000, 1000);
    assert.ok(next);
    assert.deepEqual(next.inFlightToolCalls, [call]);
    assert.equal(code(await calls.transition(owner, run, call, { ...base, to: 'succeeded', expectedRevision: 4 })), 'lease_lost');
    const recovered = { ...base, at: AT + 1000, lease: next.lease };
    assert.ok((await calls.transition(owner, run, call, { ...recovered, to: 'unknown', expectedRevision: 4 })).ok);
    assert.equal(code(await calls.transition(owner, run, call, { ...recovered, to: 'dispatching', expectedRevision: 5 })), 'invalid_transition');
    assert.equal(code(await calls.transition(owner, run, call, { ...recovered, to: 'succeeded', expectedRevision: 5 })), 'evidence_required');
    assert.ok((await calls.transition(owner, run, call, { ...recovered, to: 'succeeded', expectedRevision: 5, evidence: 'reconciliation' })).ok);
    const attempt = (await pool.query('SELECT result_kind FROM viper_engine.tool_call_attempts')).rows[0];
    assert.equal(Reflect.get(Object(attempt), 'result_kind'), 'unknown');
  } finally { await pool.end(); }
});

test('amendment closes the original call and creates a new pending approval', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    const { calls, approvals } = await setup(pool);
    assert.ok((await approvals.propose(owner, input)).ok);
    const args = { id: 'replacement' };
    const result = await approvals.revise(owner, approval, {
      newApprovalId: parseId('approval', 'approval-replacement'), newToolCallId: parseId('tool_call', 'call-replacement'),
      arguments: args, argumentsDigest: parseArgumentsDigest(createFingerprint(args, APPROVAL_ARGUMENTS_DIGEST)),
      expectedRevision: 1, expiresAt: AT + 5000, at: AT + 1, events: [],
    });
    assert.ok(result.ok && result.value.superseded.status === 'superseded' && result.value.approval.status === 'pending');
    const previous = await calls.get(owner, run, call);
    assert.ok(previous.ok && previous.value.status === 'rejected');
    assert.equal(await approvals.expireDue(AT + 5000, 10), 1);
  } finally { await pool.end(); }
});

test('maintenance expires a waiting approval and worker deferral is fenced and idempotent', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    const { approvals, leases, setNow } = await setup(pool);
    let now = AT;
    const clock = () => now;
    const worker = new SqliteWorkerControl(pool, { baseMs: 100, maxMs: 2000, authenticationMs: 500 }, clock);
    assert.ok((await approvals.propose(owner, input)).ok);
    const runs = new SqliteRunStore(pool, clock);
    assert.ok((await runs.transition(owner, run, { to: 'waiting_for_approval', expectedRevision: 2, at: AT, events: [] })).ok);
    assert.equal(await worker.maintain(10), 0);
    now = input.expiresAt;
    setNow(now);
    assert.equal(await worker.maintain(10), 1);
    const saved = await approvals.get(owner, approval);
    assert.ok(saved.ok && saved.value.status === 'expired');
    const claim = await leases.claimNext('worker', now, 1000);
    assert.ok(claim);
    const deferred = await worker.defer(claim, 'authentication_required');
    assert.deepEqual(deferred, { ok: true, value: { failures: 1, availableAt: now + 500 } });
    assert.deepEqual(await worker.defer(claim, 'execution_failure'), deferred);
    assert.ok((await leases.release(run, claim.lease, now)).ok);
    assert.equal(code(await worker.defer(claim, 'execution_failure')), 'lease_lost');
    assert.equal(await leases.claimNext('next', now, 1000), undefined);
    assert.ok((await runs.requestCancellation(owner, run, now, [])).ok);
    assert.ok(await leases.claimNext('next', now, 1000));
  } finally { await pool.end(); }
});

test('an accepted approval survives the decision deadline of its batch, for a limited grace only', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    const { approvals, setNow } = await setup(pool);
    let now = AT;
    const clock = () => now;
    const worker = new SqliteWorkerControl(pool, { baseMs: 100, maxMs: 2000, authenticationMs: 500 }, clock);
    assert.ok((await approvals.propose(owner, input)).ok);
    assert.ok((await new SqliteRunStore(pool, clock).transition(owner, run, { to: 'waiting_for_approval', expectedRevision: 2, at: AT, events: [] })).ok);
    assert.ok((await approvals.decide(owner, approval, { to: 'accepted', expectedRevision: 1, at: AT, events: [] })).ok);
    now = input.expiresAt;
    setNow(now);
    await worker.maintain(10);
    assert.equal(await approvals.expireDue(now, 10), 0);
    const kept = await approvals.get(owner, approval);
    assert.ok(kept.ok && kept.value.status === 'accepted');
    now = input.expiresAt + ACCEPTED_GRACE_MS;
    setNow(now);
    assert.equal(await approvals.expireDue(now, 10), 1);
  } finally { await pool.end(); }
});
