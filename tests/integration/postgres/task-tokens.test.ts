import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PostgresRunJournal } from '../../../src/adapters/persistence/postgres/run-journal.js';
import { PostgresRunLeaseStore } from '../../../src/adapters/persistence/postgres/lease-store.js';
import { apiDatabase } from '../../../src/bootstrap/api-database.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import type { RunClaim } from '../../../src/contracts/state/leases.js';
import type { TaskTokenCommit } from '../../../src/contracts/state/task-tokens.js';
import { createDatabase } from './database.js';
import { owner } from './fixtures.js';

test('Postgres serializes reservations from different sub-agent leases and preserves root closing tokens', async () => {
  const db = await createDatabase();
  try {
    const at = Date.now();
    const root = parseId('run', 'root-budget');
    const parent = parseId('conversation', 'conv-budget');
    const childIds = ['a', 'b'].map(name => parseId('run', `child-budget-${name}`));
    await apiDatabase(db.pool).transaction(async stores => {
      assert.ok((await stores.conversations.create(owner, { id: parent, at: at - 1 })).ok);
      assert.ok((await stores.runs.create(owner, { id: root, conversationId: parent, at: at - 1, events: [] })).ok);
      const lineage = await stores.agents.lineage(owner, root);
      assert.ok(lineage);
      for (const id of childIds) {
        await stores.agents.createChild(owner, { parent: lineage, runId: id, conversationId: parseId('conversation', `c-${id}`),
          linkId: parseId('run_link', `l-${id}`), profile: 'explorer', spawnKey: id, title: id, at });
      }
    });
    const leases = new PostgresRunLeaseStore(db.pool);
    const claims = new Map<string, RunClaim>();
    for (let index = 0; index < 3; index++) {
      const claim = await leases.claimNext(`worker-${index}`, at, 30_000);
      assert.ok(claim);
      claims.set(claim.runId, claim);
    }
    const journal = new PostgresRunJournal(db.pool, undefined, true);
    const commit = (id: typeof root, expectedRevision: number, charged: number, taskTokens?: TaskTokenCommit) =>
      journal.commit(owner, id, { lease: claims.get(id)!.lease, at, expectedRevision, commands: [],
        state: { limits: { maxTotalTokens: 20_000 }, budget: { chargedTokens: charged },
          ...(taskTokens === 'closing' ? { taskClosing: true } : {}) }, ...(taskTokens ? { taskTokens } : {}) });
    assert.ok((await commit(root, 0, 7_000)).ok);
    const children = await Promise.all(childIds.map(id => commit(id, 0, 6_000, 'work')));
    assert.equal(children.filter(result => result.ok).length, 1);
    const loser = childIds[children.findIndex(result => !result.ok)]!;
    assert.equal(children.find(result => !result.ok)?.error.code, 'task_budget_exhausted');
    assert.deepEqual(await journal.taskTokens(owner, loser), { root: false, closing: false, remaining: 7_000, workRemaining: 3_000 });
    const unauthorizedClose = await commit(loser, 0, 2_000, 'closing');
    assert.ok(!unauthorizedClose.ok && unauthorizedClose.error.code === 'task_budget_exhausted');
    assert.ok((await commit(root, 1, 12_000, 'closing')).ok);
    assert.deepEqual(await journal.taskTokens(owner, loser), { root: false, closing: true, remaining: 2_000, workRemaining: 0 });
  } finally { await db.drop(); }
});
