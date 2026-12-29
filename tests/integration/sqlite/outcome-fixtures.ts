import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import type { OutcomeVerifier } from '../../../src/agent/runtime/verification.js';
import { APPROVAL_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/approval-schema.js';
import { SqliteCheckpointReader } from '../../../src/adapters/persistence/sqlite/checkpoint-reader.js';
import { JOURNAL_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/journal-schema.js';
import { MESSAGE_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/message-schema.js';
import { SqliteMessageStore } from '../../../src/adapters/persistence/sqlite/message-store.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { RUN_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/run-schema.js';
import { SqliteConversationStore, SqliteRunStore } from '../../../src/adapters/persistence/sqlite/run-store.js';
import { createSqliteDurableRunDriver } from '../../../src/bootstrap/durable-sqlite.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { ModelResult } from '../../../src/contracts/models/gateway.js';
import { ScriptedModel } from '../../support/agent/scripted-model.js';
import { acceptAll, StubMcp, success } from '../../unit/runtime/harness.js';
import { clock, ids } from '../postgres/durable-fixtures.js';
import { owner } from '../postgres/fixtures.js';

/** One run (`simpan A`) with a write and a read tool, delivered by the real SQLite driver. */
const conversationId = parseId('conversation', 'conv-verify');
const runId = parseId('run', 'run-verify');
const connection = { id: parseId('mcp_connection', 'conn'), serverId: parseId('mcp_server', 'server') };
const toolRef = (name: string) => ({ connectionId: connection.id, serverId: connection.serverId, name, definitionVersion: 'v1' });
const user = (id: string, text: string) => parseMessage({ id, role: 'user', content: [{ type: 'text', text }] });

async function setup(pool: SqlitePool) {
  await pool.migrate(RUN_SPIKE_SCHEMA + MESSAGE_SPIKE_SCHEMA + APPROVAL_SPIKE_SCHEMA + JOURNAL_SPIKE_SCHEMA);
  const at = clock.now();
  await pool.query(`INSERT INTO viper_engine.mcp_servers (id,app_id,tenant_key,transport,endpoint_ref,created_at_ms,updated_at_ms)
    VALUES ('server','app-a','','stdio','ref:test',?,?)`, [at, at]);
  await pool.query(`INSERT INTO viper_engine.mcp_connections (id,server_id,actor_id,app_id,tenant_key,auth_state,created_at_ms,updated_at_ms)
    VALUES ('conn','server','actor-a','app-a','','ready',?,?)`, [at, at]);
  assert.ok((await new SqliteConversationStore(pool).create(owner, { id: conversationId, at })).ok);
  assert.ok((await new SqliteRunStore(pool).create(owner, { id: runId, conversationId, at, events: [] })).ok);
  assert.ok((await new SqliteMessageStore(pool).append(owner, conversationId, { at, expectedRevision: 1, messages: [user('prompt', 'simpan A')] })).ok);
}

type DriverOptions = Parameters<typeof createSqliteDurableRunDriver>[1];
export interface Delivery extends Partial<Pick<DriverOptions, 'onEvent' | 'policy'>> { readonly mcp?: StubMcp; readonly signal?: AbortSignal }

export function deliver(pool: SqlitePool, frames: readonly ModelResult[], verifyOutcome: OutcomeVerifier, options: Delivery = {}) {
  const { mcp = new StubMcp(() => success({ saved: true })), signal, ...driver } = options;
  return createSqliteDurableRunDriver(pool, { model: new ScriptedModel(frames.map(result => ({ result })), clock),
    mcp, clock, ids, validator: acceptAll, provider: 'scripted', policy: { decide: () => 'execute' }, ...driver,
    configure: async scope => ({ model: 'fixture', maxModelCalls: 9, maxOutputTokens: 100, verifyOutcome,
      tools: ['save', 'lookup'].map(alias => ({ alias, context: { scope, connection }, definition: { ref: toolRef(alias), inputSchema: { type: 'object' },
        ...(alias === 'lookup' ? { annotations: { readOnlyHint: true } } : {}) } })) }) }).runOnce('worker', signal);
}

export async function load(pool: SqlitePool) {
  const saved = await new SqliteCheckpointReader(pool).load(owner, runId);
  assert.ok(saved.ok);
  return saved.value;
}

/** Stored as the run input API does: without the run's ID. */
export async function answer(pool: SqlitePool, text: string) {
  const { conversationRevision, run } = await load(pool);
  assert.ok((await new SqliteMessageStore(pool).append(owner, conversationId, { at: clock.now(),
    expectedRevision: conversationRevision, messages: [user('answer', text)] })).ok);
  assert.ok((await new SqliteRunStore(pool).wake(owner, runId, { expectedRevision: run.revision, at: clock.now(), events: [] })).ok);
}

/** Runs `body` on a fresh database; `reopen` simulates a new process. */
export async function withRun(body: (pool: SqlitePool, reopen: () => Promise<SqlitePool>) => Promise<void>) {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-verify-'));
  const engine = path.join(dir, 'engine.db');
  let pool = new SqlitePool({ engine });
  try {
    await setup(pool);
    await body(pool, async () => { await pool.end(); pool = new SqlitePool({ engine }); return pool; });
  } finally {
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  }
}
