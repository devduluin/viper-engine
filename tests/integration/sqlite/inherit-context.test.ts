import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { APPROVAL_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/approval-schema.js';
import { JOURNAL_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/journal-schema.js';
import { MESSAGE_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/message-schema.js';
import { SqliteMessageStore } from '../../../src/adapters/persistence/sqlite/message-store.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { RUN_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/run-schema.js';
import { SqliteConversationStore, SqliteRunStore } from '../../../src/adapters/persistence/sqlite/run-store.js';
import { createSqliteDurableRunDriver } from '../../../src/bootstrap/durable-sqlite.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { ScriptedModel } from '../../support/agent/scripted-model.js';
import { oldHistory, policy, user } from '../../support/context/history.js';
import { acceptAll, finalText, StubMcp, success } from '../../unit/runtime/harness.js';
import { clock, ids } from '../postgres/durable-fixtures.js';
import { owner } from '../postgres/fixtures.js';

const conversationId = parseId('conversation', 'conv-inherit');

async function append(pool: SqlitePool, messages: readonly Message[], runId?: string) {
  const found = await pool.query('SELECT revision FROM viper_engine.conversations WHERE id = ?', [conversationId]);
  const revision = Number((found.rows[0] as { revision: number }).revision);
  assert.ok((await new SqliteMessageStore(pool).append(owner, conversationId, { at: clock.now(), expectedRevision: revision, messages,
    ...(runId === undefined ? { imported: true as const } : { runId: parseId('run', runId) }) })).ok);
}

/** One user turn, run to completion; returns the exact messages the model received. */
async function turn(pool: SqlitePool, id: string, inherit: boolean | undefined, model = 'same', historyLimit?: number) {
  const at = clock.now();
  assert.ok((await new SqliteRunStore(pool).create(owner, { id: parseId('run', id), conversationId, at, events: [] })).ok);
  await append(pool, [user(`${id}-prompt`, `Question ${id}`)], id);
  const gateway = new ScriptedModel([{ result: finalText(`Answer ${id}`) }], clock);
  const runner = createSqliteDurableRunDriver(pool, { model: gateway, mcp: new StubMcp(() => success({})), clock, ids, validator: acceptAll,
    policy: { decide: () => 'execute' }, provider: 'scripted', leaseMs: 3000, heartbeatMs: 300,
    resolveRunModel: () => ({ provider: 'scripted', model, gateway }),
    ...(inherit === undefined ? {} : { inheritContext: () => inherit }),
    configure: async () => ({ model, maxModelCalls: 4, maxOutputTokens: 100, limits: { maxDurationMs: 15000 }, tools: [], context: policy }) }, historyLimit);
  const result = await runner.runOnce(`worker-${id}`);
  assert.equal(result.kind === 'settled' && result.status, 'completed');
  const request = gateway.requests[0]; assert.ok(request);
  return request.messages.filter(message => message.role !== 'system');
}

async function withPool(work: (pool: SqlitePool) => Promise<void>) {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-inherit-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await pool.migrate(RUN_SPIKE_SCHEMA + MESSAGE_SPIKE_SCHEMA + APPROVAL_SPIKE_SCHEMA + JOURNAL_SPIKE_SCHEMA);
    assert.ok((await new SqliteConversationStore(pool).create(owner, { id: conversationId, at: clock.now() })).ok);
    await append(pool, oldHistory());
    await work(pool);
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
}

test('the next run starts on the exact messages the previous run ended with, for several runs', async () => {
  await withPool(async pool => {
    const first = await turn(pool, 'run-1', true);
    assert.ok(first.length < oldHistory().length, 'the fixture must compact history');
    const second = await turn(pool, 'run-2', true);
    assert.deepEqual(second.slice(0, first.length), first);
    assert.ok(JSON.stringify(second.at(-1)).includes('Question run-2'));
    const third = await turn(pool, 'run-3', true);
    assert.deepEqual(third.slice(0, second.length), second);
  });
});

test('a declined, absent or other-model context starts fresh and still completes', async () => {
  for (const [inherit, model] of [[false, 'same'], [undefined, 'same'], [true, 'other']] as const) {
    await withPool(async pool => {
      const first = await turn(pool, 'run-1', true);
      const second = await turn(pool, 'run-2', inherit, model);
      assert.notDeepEqual(second.slice(0, first.length), first);
      assert.ok(JSON.stringify(second.at(-1)).includes('Question run-2'));
    });
  }
});

test('a bounded history window keeps its start while inheriting, slides after twice the limit, and never slides early', async () => {
  await withPool(async pool => {
    let previous = await turn(pool, 'run-0', true, 'same', 3); let slides = 0;
    for (let index = 1; index <= 8; index += 1) {
      const next = await turn(pool, `run-${index}`, true, 'same', 3);
      assert.ok(JSON.stringify(next.at(-1)).includes(`Question run-${index}`));
      if (JSON.stringify(next.slice(0, previous.length)) !== JSON.stringify(previous)) slides += 1;
      previous = next;
    }
    assert.ok(slides >= 1 && slides <= 3, `expected a few slides, saw ${slides}`);
  });
});
