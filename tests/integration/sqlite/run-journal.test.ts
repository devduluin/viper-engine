import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { APPROVAL_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/approval-schema.js';
import { SqliteCheckpointReader } from '../../../src/adapters/persistence/sqlite/checkpoint-reader.js';
import { JOURNAL_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/journal-schema.js';
import { SqliteRunLeaseStore } from '../../../src/adapters/persistence/sqlite/lease-store.js';
import { MESSAGE_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/message-schema.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { SqliteRunJournal } from '../../../src/adapters/persistence/sqlite/run-journal.js';
import { RUN_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/run-schema.js';
import { SqliteConversationStore, SqliteRunStore } from '../../../src/adapters/persistence/sqlite/run-store.js';
import { queueSteering, SqliteRunSteering } from '../../../src/adapters/persistence/sqlite/run-steering.js';
import { messageCacheFor } from '../../../src/adapters/persistence/sqlite/message-cache.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import type { JournalCommand } from '../../../src/contracts/state/journal.js';
import { AT, event, owner, other } from '../postgres/fixtures.js';

const conversationId = parseId('conversation', 'conv-journal');
const runId = parseId('run', 'run-journal');
const stepId = parseId('step', 'step-journal');
const modelCallId = parseId('model_call', 'model-journal');
const message = { id: parseId('message', 'steered'), role: 'user', content: [{ type: 'text', text: 'Focus here' }] } as const;
const usage = { source: 'provider', inputTokens: 5, outputTokens: 3, totalTokens: 8 } as const;

test('journal rolls back cross-store writes, commits checkpoint and steering together, and reopens from disk', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-journal-'));
  const engine = path.join(dir, 'engine.db');
  const first = new SqlitePool({ engine });
  const now = () => AT;
  try {
    await first.migrate(RUN_SPIKE_SCHEMA + MESSAGE_SPIKE_SCHEMA + APPROVAL_SPIKE_SCHEMA + JOURNAL_SPIKE_SCHEMA);
    assert.ok((await new SqliteConversationStore(first).create(owner, { id: conversationId, at: AT })).ok);
    const runs = new SqliteRunStore(first, now);
    assert.ok((await runs.create(owner, { id: runId, conversationId, at: AT, events: [] })).ok);
    assert.ok((await runs.transition(owner, runId, { to: 'running', expectedRevision: 1, at: AT, events: [] })).ok);
    await first.transaction(tx => queueSteering(tx, owner, runId, { inputId: 'steering-1', at: AT, message }));
    const lease = await new SqliteRunLeaseStore(first, now).claimNext('worker', AT, 1_000);
    assert.ok(lease);
    const base = { expectedRevision: 0, lease: lease.lease, at: AT, state: { stage: 'finish' } };
    const commands: readonly JournalCommand[] = [
      { kind: 'step_start', input: { runId, stepId, stepIndex: 1, at: AT, events: [event('step.started')] } },
      { kind: 'model_start', input: { runId, stepId, modelCallId, attempt: 1, at: AT, provider: 'test', model: 'fixture' } },
      { kind: 'model_finish', input: { runId, modelCallId, at: AT, outcome: 'succeeded', usage } },
      { kind: 'messages', input: { runId, expectedRevision: 1, at: AT, messages: [message], events: [event('message.completed')] } },
    ];
    const journal = new SqliteRunJournal(first, now);
    const failed = await journal.commit(owner, runId, { ...base, commands: [...commands, { kind: 'steering_settle', mode: 'require_none' }] });
    assert.ok(!failed.ok && failed.error.code === 'steering_pending');
    assert.equal(messageCacheFor(first).size, 0, 'a rolled-back message must not be remembered');
    const unchanged = await new SqliteCheckpointReader(first, now).load(owner, runId);
    assert.ok(unchanged.ok);
    assert.equal(unchanged.value.execution, undefined);
    assert.equal(unchanged.value.lastEventSequence, 0);
    assert.deepEqual(unchanged.value.history, []);
    assert.equal(unchanged.value.usage?.modelCalls, 0);
    assert.equal((await new SqliteRunSteering(first).pending(owner, runId, 3)).length, 1);
    const completed = await journal.commit(owner, runId, {
      ...base, commands: [...commands, { kind: 'steering_consume', messageIds: [message.id] }, { kind: 'steering_settle', mode: 'require_none' }],
    });
    assert.ok(completed.ok);
    assert.equal(completed.value.execution?.revision, 1);
    assert.equal(completed.value.lastEventSequence, 2);
    assert.equal(completed.value.usage?.totalTokens, 8);
    assert.equal((await new SqliteRunSteering(first).pending(owner, runId, 3)).length, 0);
    assert.ok(!(await journal.commit(owner, runId, { ...base, commands: [] })).ok);
    const bumped = await journal.commit(owner, runId, { ...base, expectedRevision: 1, state: { stage: 'done' }, commands: [] });
    assert.ok(bumped.ok);
    assert.equal(bumped.value.execution?.revision, 2);
    assert.equal(messageCacheFor(first).size, 1);
    assert.equal(bumped.value.history[0], completed.value.history[0], 'a committed message is decoded once');
    await first.end();

    const reopened = new SqlitePool({ engine });
    try {
      const reader = new SqliteCheckpointReader(reopened, now);
      assert.deepEqual(await reader.load(owner, runId), bumped);
      assert.ok(!(await reader.load(other, runId)).ok);
    } finally { await reopened.end(); }
  } finally {
    await first.end();
    await rm(dir, { recursive: true, force: true });
  }
});
