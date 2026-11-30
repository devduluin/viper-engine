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
