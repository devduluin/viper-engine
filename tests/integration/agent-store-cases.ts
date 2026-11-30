import assert from 'node:assert/strict';
import type { ApiDatabase } from '../../src/contracts/api/control.js';
import { parseId } from '../../src/contracts/identity/ids.js';
import { parseMessage } from '../../src/contracts/messages/parse-message.js';
import { testScope } from '../support/agent/setup.js';

/** Driver-independent AgentRunStore cases, run against PostgreSQL and SQLite. */
export async function agentStoreCases(database: ApiDatabase) {
  const scope = testScope();
  const at = 1_800_000_000_000;
  const conversationId = parseId('conversation', 'conv-root');
  const parentId = parseId('run', 'run-root');
  await database.transaction(async stores => {
    await stores.conversations.create(scope, { id: conversationId, at });
    assert.ok((await stores.runs.create(scope, { id: parentId, conversationId, at, events: [] })).ok);
    const message = parseMessage({ id: 'msg-root', role: 'user', content: [{ type: 'text', text: 'hello' }] });
    assert.ok((await stores.messages.append(scope, conversationId, { expectedRevision: 1, at, runId: parentId, messages: [message] })).ok);
  });
  const parent = await database.snapshot(stores => stores.agents.lineage(scope, parentId));
  assert.deepEqual(parent && { ...parent }, { runId: parentId, conversationId, rootRunId: parentId, depth: 0, status: 'queued' });

  const spawn = (n: number) => database.transaction(stores => stores.agents.createChild(scope, { parent: parent!,
    runId: parseId('run', `run-child-${n}`), conversationId: parseId('conversation', `conv-child-${n}`), linkId: `link-${n}`,
    profile: 'explorer', spawnKey: `k${n}`, title: `Explorer ${n}`, at }));
  const first = await spawn(1);
  await spawn(2);
  await assert.rejects(spawn(1), 'a spawn key creates one child');
  const found = await database.snapshot(stores => stores.agents.findSpawn(scope, parentId, 'k1'));
  assert.equal(found?.runId, first.runId);
  assert.deepEqual({ ...await database.snapshot(stores => stores.agents.treeCounts(scope, parentId)) }, { live: 2, total: 2 });
  const child = await database.snapshot(stores => stores.agents.lineage(scope, first.runId));
  assert.deepEqual([child?.depth, child?.rootRunId], [1, parentId]);

  // Child 1 answers and completes; then the parent awaits both: one link is born satisfied, one stays open.
  await database.transaction(async stores => {
    const reply = parseMessage({ id: 'msg-child', role: 'assistant', content: [{ type: 'text', text: 'found 3 issues' }] });
    assert.ok((await stores.messages.append(scope, first.conversationId, { expectedRevision: 1, at, runId: first.runId, messages: [reply] })).ok);
  });
  await database.transaction(stores => stores.control.lockRun(scope, first.runId));
  const open = await database.transaction(async stores => {
    const running = await stores.runs.get(scope, first.runId);
    assert.ok(running.ok);
    return stores.agents.awaitChildren(scope, parentId, [{ linkId: 'await-1', childRunId: first.runId },
      { linkId: 'await-2', childRunId: parseId('run', 'run-child-2') }], at);
  });
  assert.equal(open, 2, 'both children are still queued');
  const children = await database.snapshot(stores => stores.agents.children(scope, parentId));
  assert.deepEqual(children.map(item => [item.runId, item.profile, item.status]),
    [['run-child-1', 'explorer', 'queued'], ['run-child-2', 'explorer', 'queued']]);
  assert.equal(await database.snapshot(stores => stores.agents.finalText(scope, first, 64)), 'found 3 issues');
  assert.match(await database.snapshot(stores => stores.agents.finalText(scope, first, 10)), /truncated/);
  await assert.rejects(database.transaction(stores => stores.agents.awaitChildren(scope, parentId,
    [{ linkId: 'await-x', childRunId: parentId }], at)), /child of this run/);
  // Child conversations never reach the user's history list.
  const listed = await database.snapshot(stores => stores.control.listConversations(scope, undefined, 50));
  assert.deepEqual(listed.map(item => item['conversationId']), ['conv-root']);
}
