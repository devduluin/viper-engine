import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { migrateSqlitePrototype } from '../../../src/adapters/persistence/sqlite/migrate.js';
import { SqliteRunJournal } from '../../../src/adapters/persistence/sqlite/run-journal.js';
import { SqliteRunLeaseStore } from '../../../src/adapters/persistence/sqlite/lease-store.js';
import { SqliteCheckpointReader } from '../../../src/adapters/persistence/sqlite/checkpoint-reader.js';
import { sqliteApiDatabase } from '../../../src/bootstrap/api-database-sqlite.js';
import { createSqliteDurableRunDriver } from '../../../src/bootstrap/durable-sqlite.js';
import { initialState, encodeState } from '../../../src/application/durable/state.js';
import type { RunClaim } from '../../../src/contracts/state/leases.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { AT, owner, other } from '../postgres/fixtures.js';
import { clock, ids } from '../postgres/durable-fixtures.js';
import { ScriptedModel } from '../../support/agent/scripted-model.js';
import { acceptAll, callsOf, finalText, StubMcp, success } from '../../unit/runtime/harness.js';

const root = parseId('run', 'root-budget');
const parent = parseId('conversation', 'conv-budget');
const childIds = ['a', 'b'].map(value => parseId('run', `child-budget-${value}`));
const state = (charged: number, closing = false) => ({ limits: { maxTotalTokens: 20_000 },
  budget: { chargedTokens: charged }, ...(closing ? { taskClosing: true } : {}) });

test('parallel task reservations share a durable ceiling and only the root can use the closing reserve', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-task-tokens-'));
  const location = path.join(dir, 'engine.db');
  const first = new SqlitePool({ engine: location });
  const now = () => AT;
  try {
    await migrateSqlitePrototype(first);
    const db = sqliteApiDatabase(first, now);
    await db.transaction(async stores => {
      assert.ok((await stores.conversations.create(owner, { id: parent, at: AT - 1 })).ok);
      assert.ok((await stores.runs.create(owner, { id: root, conversationId: parent, at: AT - 1, events: [] })).ok);
      const lineage = await stores.agents.lineage(owner, root);
      assert.ok(lineage);
      for (const id of childIds) {
        await stores.agents.createChild(owner, { parent: lineage, runId: id, conversationId: parseId('conversation', `c-${id}`),
          linkId: parseId('run_link', `l-${id}`), profile: 'explorer', spawnKey: id, title: id, at: AT });
      }
    });
    const leases = new SqliteRunLeaseStore(first, now);
    const claims = new Map<string, RunClaim>();
    for (let i = 0; i < 3; i++) {
      const claim = await leases.claimNext(`worker-${i}`, AT, 20_000);
      assert.ok(claim);
      claims.set(claim.runId, claim);
    }
    const rootJournal = new SqliteRunJournal(first, now, undefined, true);
    const childJournal = new SqliteRunJournal(first, now, undefined, true);
    const commit = (journal: SqliteRunJournal, id: typeof root, expectedRevision: number, charged: number,
      taskTokens?: 'work' | 'closing' | 'settle') => journal.commit(owner, id, { lease: claims.get(id)!.lease,
      at: AT, expectedRevision, state: state(charged, taskTokens === 'closing'), commands: [], ...(taskTokens ? { taskTokens } : {}) });
    assert.ok((await commit(rootJournal, root, 0, 7_000)).ok);
    const child = childIds.map((id, index) => commit(index === 0 ? rootJournal : childJournal, id, 0, 6_000, 'work'));
    const results = await Promise.all(child);
    assert.equal(results.filter(result => result.ok).length, 1);
    const blocked = results.find(result => !result.ok);
    assert.equal(blocked?.error.code, 'task_budget_exhausted');
    const winner = childIds[results.findIndex(result => result.ok)]!;
    const loser = childIds.find(id => id !== winner)!;
    assert.deepEqual(await childJournal.taskTokens(owner, loser), { root: false, closing: false, remaining: 7_000, workRemaining: 3_000 });
    assert.equal(await childJournal.taskTokens(other, loser), undefined);
    assert.ok((await commit(childJournal, winner, 1, 4_000, 'settle')).ok);
    assert.ok((await commit(rootJournal, root, 1, 14_000, 'closing')).ok);
    assert.deepEqual(await childJournal.taskTokens(owner, loser), { root: false, closing: true, remaining: 2_000, workRemaining: 0 });
    const refused = await commit(childJournal, loser, 0, 1_000, 'work');
    assert.ok(!refused.ok && refused.error.code === 'task_budget_exhausted');
    const before = await new SqliteCheckpointReader(first, now).load(owner, loser);
    assert.ok(before.ok && before.value.execution === undefined);
    await first.end();
    const reopened = new SqlitePool({ engine: location });
    try {
      assert.equal((await new SqliteRunJournal(reopened, now, undefined, true).taskTokens(owner, root))?.closing, true);
    } finally { await reopened.end(); }
  } finally {
    await first.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('worker publishes the closing answer when actual provider usage consumes all remaining work tokens', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-task-closing-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await migrateSqlitePrototype(pool);
    const at = clock.now();
    await sqliteApiDatabase(pool, clock.now).transaction(async stores => {
      assert.ok((await stores.conversations.create(owner, { id: parent, at })).ok);
      assert.ok((await stores.runs.create(owner, { id: root, conversationId: parent, at, events: [] })).ok);
      const message = parseMessage({ id: 'task-user', role: 'user', content: [{ type: 'text', text: 'Review progress.' }] });
      assert.ok((await stores.messages.append(owner, parent, { at, expectedRevision: 1, runId: root, messages: [message] })).ok);
    });
    const metered = { ...callsOf(['discarded-read', 'lookup']), usage: {
      source: 'provider', inputTokens: 16_001, outputTokens: 1, totalTokens: 16_002,
    } as const };
    const model = new ScriptedModel([{ result: metered }, { result: finalText('Pemeriksaan belum selesai. Progres tersimpan.') }], clock);
    const mcp = new StubMcp(() => success({}));
    const driver = createSqliteDurableRunDriver(pool, { model, mcp, clock, ids, validator: acceptAll, provider: 'scripted',
      sharedTaskTokenBudget: true, policy: { decide: () => 'execute' },
      configure: async () => ({ model: 'fixture', maxModelCalls: 4, maxOutputTokens: 512, limits: { maxTotalTokens: 20_000 }, tools: [] }) });
    const settled = await driver.runOnce('root-worker');
    assert.deepEqual(settled, { kind: 'settled', runId: root, status: 'partial', reason: 'token_budget_closing' });
    assert.equal(mcp.calls.length, 0);
    assert.equal(model.requests.length, 2);
    assert.deepEqual(model.requests.at(-1)?.tools, []);
    const saved = await new SqliteCheckpointReader(pool, clock.now).load(owner, root);
    assert.ok(saved.ok);
    assert.equal(saved.value.execution?.state['taskClosing'], true);
    assert.match(JSON.stringify(saved.value.history.at(-1)), /token_budget_closing.*Pemeriksaan belum selesai/);
  } finally {
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('recovery clears stale taskClosing lockup when a closing model call crashed mid-flight', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-task-recover-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await migrateSqlitePrototype(pool);
    const crashRun = parseId('run', 'root-crash-closing');
    const crashConv = parseId('conversation', 'conv-crash-closing');
    await sqliteApiDatabase(pool, clock.now).transaction(async stores => {
      assert.ok((await stores.conversations.create(owner, { id: crashConv, at: clock.now() })).ok);
      assert.ok((await stores.runs.create(owner, { id: crashRun, conversationId: crashConv, at: clock.now(), events: [] })).ok);
      await stores.messages.append(owner, crashConv, { at: clock.now(), expectedRevision: 1, runId: crashRun,
        messages: [parseMessage({ id: 'crash-u', role: 'user', content: [{ type: 'text', text: 'Finish closing.' }] })] });
    });
    const leases = new SqliteRunLeaseStore(pool, () => clock.now());
    const claim = (await leases.claimNext('crash-w1', clock.now(), 30_000))!;
    const crashJournal = new SqliteRunJournal(pool, () => clock.now(), undefined, true);
    const stepId = parseId('step', 'crash-step'); const mcId = parseId('model_call', 'crash-mc');
    const saved = initialState({ model: 'fixture', maxModelCalls: 4, maxOutputTokens: 512, limits: { maxTotalTokens: 20_000 } }, clock.now());
    saved.budget = { ...saved.budget, chargedTokens: 16_500 }; saved.modelCalls = 1; saved.stepIndex = 1;
    saved.stepId = stepId; saved.modelCallId = mcId; saved.modelPending = true; saved.taskClosing = true;
    assert.ok((await crashJournal.commit(owner, crashRun, {
      lease: claim.lease, at: clock.now(), expectedRevision: 0, taskTokens: 'closing',
      state: encodeState(saved),
      commands: [
        { kind: 'run_transition', input: { to: 'running', expectedRevision: 1, at: clock.now(), events: [] } },
        { kind: 'step_start', input: { runId: crashRun, stepId, stepIndex: 1, at: clock.now(), events: [] } },
        { kind: 'model_start', input: { runId: crashRun, stepId, modelCallId: mcId, provider: 'scripted', model: 'fixture', attempt: 1, at: clock.now() } },
      ],
    })).ok);
    await leases.release(crashRun, claim.lease, clock.now());
    const recoverDriver = createSqliteDurableRunDriver(pool, {
      model: new ScriptedModel([{ result: finalText('Recovered closing answer.') }], clock),
      mcp: new StubMcp(() => success({})), clock, ids, validator: acceptAll, provider: 'scripted',
      sharedTaskTokenBudget: true, policy: { decide: () => 'execute' },
      configure: async () => ({ model: 'fixture', maxModelCalls: 4, maxOutputTokens: 512, limits: { maxTotalTokens: 20_000 }, tools: [] }),
    });
    assert.deepEqual(await recoverDriver.runOnce('crash-w2'), { kind: 'settled', runId: crashRun, status: 'partial', reason: 'token_budget_closing' });
    const afterCrash = await new SqliteCheckpointReader(pool, clock.now).load(owner, crashRun);
    assert.ok(afterCrash.ok);
    assert.match(JSON.stringify(afterCrash.value.history.at(-1)), /Recovered closing answer/);
  } finally {
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  }
});
