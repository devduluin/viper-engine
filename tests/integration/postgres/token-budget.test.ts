import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from './database.js';
import { driver, setupRun, clock } from './durable-fixtures.js';
import { decided, finalText } from '../../unit/runtime/harness.js';
import { DurableRunDriver } from '../../../src/application/durable/driver.js';
import { PostgresMessageStore } from '../../../src/adapters/persistence/postgres/message-store.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { owner } from './fixtures.js';
import { PostgresCheckpointReader } from '../../../src/adapters/persistence/postgres/checkpoint-reader.js';
import { parseJsonObject } from '../../../src/contracts/messages/json.js';

test('reservation is committed to PostgreSQL before provider execution', async () => {
  const db = await createDatabase();
  try {
    const run = await setupRun(db.pool, 'tokens-reservation');
    const reader = new PostgresCheckpointReader(db.pool); let reserved = 0;
    const h = await driver(db.pool, [finalText('Done')], { onEvent: async event => {
      if (event.type !== 'model_call_started') return;
      const checkpoint = await reader.load(owner, run.runId); assert.ok(checkpoint.ok);
      const budget = parseJsonObject(checkpoint.value.execution?.state['budget']);
      reserved = Number(budget['chargedTokens']);
      assert.ok(reserved > 0);
    } });
    const configure = h.deps.configure;
    const instance = new DurableRunDriver({ ...h.deps, configure: async (...args) => ({ ...await configure(...args),
      limits: { maxTotalTokens: 10000, maxDurationMs: 15000 } }) });
    const result = await instance.runOnce('tokens-reservation');
    assert.ok(result.kind === 'settled' && result.status === 'completed');
    assert.equal(h.model.requests.length, 1); assert.ok(reserved > 0);
  } finally { await db.drop(); }
});

test('token preflight stop journals a user-visible notice without starting a provider call', async () => {
  const db = await createDatabase();
  try {
    const run = await setupRun(db.pool, 'tokens-preflight');
    const h = await driver(db.pool, []); const configure = h.deps.configure;
    const instance = new DurableRunDriver({ ...h.deps, configure: async (...args) => ({ ...await configure(...args),
      limits: { maxTotalTokens: 1, maxDurationMs: 15000 } }) });
    const stopped = await instance.runOnce('tokens-preflight');
    assert.ok(stopped.kind === 'settled' && stopped.reason === 'token_limit');
    assert.equal(h.model.requests.length, 0);
    const checkpoint = await h.deps.checkpoints.load(owner, run.runId); assert.ok(checkpoint.ok);
    assert.match(JSON.stringify(checkpoint.value.history), /batas token/i);
  } finally { await db.drop(); }
});

test('token usage and original profile survive a new process/configuration after user clarification', async () => {
  const db = await createDatabase();
  try {
    const run = await setupRun(db.pool, 'tokens-resume');
    const frame = { ...decided({ kind: 'needs_input', question: 'Which report?' }),
      usage: { source: 'provider', inputTokens: 3000, outputTokens: 1, totalTokens: 3001 } as const };
    const h = await driver(db.pool, [frame]); const configure = h.deps.configure;
    const first = new DurableRunDriver({ ...h.deps, configure: async (...args) => ({ ...await configure(...args),
      limits: { maxTotalTokens: 5000, maxDurationMs: 15000 } }) });
    const paused = await first.runOnce('tokens-first');
    assert.ok(paused.kind === 'settled' && paused.status === 'waiting_for_input');
    const saved = await h.deps.checkpoints.load(owner, run.runId); assert.ok(saved.ok);
    assert.match(JSON.stringify(saved.value.execution?.state), /"chargedTokens":3001/);
    const messages = new PostgresMessageStore(db.pool);
    assert.ok((await messages.append(owner, run.conversationId, { expectedRevision: saved.value.conversationRevision,
      at: clock.now(), messages: [parseMessage({ id: 'tokens-answer', role: 'user', content: [{ type: 'text', text: 'November' }] })] })).ok);
    assert.ok((await h.deps.runs.wake(owner, run.runId, { expectedRevision: saved.value.run.revision, at: clock.now(), events: [] })).ok);
    const next = await driver(db.pool, [finalText('Must not request')]);
    const result = await next.driver.runOnce('tokens-next');
    assert.ok(result.kind === 'settled' && result.reason === 'token_limit');
    assert.equal(next.model.requests.length, 0);
    const restored = await next.deps.checkpoints.load(owner, run.runId); assert.ok(restored.ok);
    assert.match(JSON.stringify(restored.value.execution?.state), /"maxTotalTokens":5000/);
  } finally { await db.drop(); }
});
