import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqliteLearningStore } from '../../../src/adapters/persistence/sqlite/learning-store.js';
import { SqliteMessageStore } from '../../../src/adapters/persistence/sqlite/message-store.js';
import { migrateSqlitePrototype } from '../../../src/adapters/persistence/sqlite/migrate.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { SqliteRecallStore } from '../../../src/adapters/persistence/sqlite/recall-store.js';
import { SqliteConversationStore, SqliteRunStore } from '../../../src/adapters/persistence/sqlite/run-store.js';
import { SqliteUserMemoryStore } from '../../../src/adapters/persistence/sqlite/user-memory-store.js';
import { sqliteApiDatabase } from '../../../src/bootstrap/api-database-sqlite.js';
import { createSqliteDurableRunDriver } from '../../../src/bootstrap/durable-sqlite.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { ScriptedModel } from '../../support/agent/scripted-model.js';
import { acceptAll, executeAll, finalText, StubMcp, success } from '../../unit/runtime/harness.js';
import { clock, ids } from '../postgres/durable-fixtures.js';
import { AT, other, owner, tenanted } from '../postgres/fixtures.js';

test('SQLite memory is scoped, deduplicated, revision checked, and audited without listing source conversations', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    await migrateSqlitePrototype(pool);
    const memory = new SqliteUserMemoryStore(pool, { now: () => AT }, ids);
    const recall = new SqliteRecallStore(pool);
    const text = 'Échéance setiap Jumat';
    const note = await memory.save(owner, { requestId: 'remember-1', text });
    const duplicate = await memory.save(owner, { requestId: 'remember-2', text });
    assert.equal(duplicate.noteId, note.noteId);
    assert.deepEqual(await memory.save(owner, { requestId: 'remember-1', text }), note);
    assert.equal((await recall.notes(owner, { query: 'échéance', limit: 10 })).items[0]?.noteId, note.noteId);
    assert.equal((await recall.search(owner, { query: 'échéance', limit: 10 })).items[0]?.trust, 'untrusted_history');
    for (const scope of [other, tenanted]) {
      assert.deepEqual((await recall.notes(scope, { limit: 10 })).items, []);
      assert.equal((await recall.get(scope, note.noteId)).ok, false);
    }
    assert.deepEqual(await sqliteApiDatabase(pool).snapshot(stores => stores.control.listConversations(owner, undefined, 10)), []);
    await assert.rejects(memory.save(owner, { requestId: 'bad-revision', noteId: note.noteId, expectedRevision: 2, text: 'invalid' }), { code: 'REVISION_CONFLICT' });
    assert.equal((await recall.search(owner, { query: 'invalid', limit: 10 })).items.length, 0);
    const fixed = await memory.save(owner, { requestId: 'remember-fix', noteId: note.noteId, expectedRevision: 1, text: 'Pertahankan istilah asli' });
    assert.equal(fixed.revision, 2);
    const removed = await memory.delete(owner, note.noteId, { requestId: 'forget-1', expectedRevision: 2 });
    assert.equal(removed.status, 'deleted');
    assert.equal(removed.text, undefined);
    const audit = await recall.changes(owner, note.noteId, 10);
    assert.ok(audit.ok);
    assert.deepEqual(audit.value.items.map(change => change.action), ['deleted', 'corrected', 'created']);
    await assert.rejects(pool.query('DELETE FROM viper_engine.memory_note_changes'), /immutable/);
  } finally { await pool.end(); }
});

test('conversation-scoped memory lives only in its chat scope and is revised there by the agent', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    await migrateSqlitePrototype(pool);
    const memory = new SqliteUserMemoryStore(pool, { now: () => AT }, ids);
    const recall = new SqliteRecallStore(pool);
    const conversations = new SqliteConversationStore(pool);
    const group = parseId('conversation', 'group-conv-1'); const groupAgain = parseId('conversation', 'group-conv-2');
    const privateChat = parseId('conversation', 'private-conv');
    assert.ok((await conversations.create(owner, { id: group, at: AT, memoryScopeKey: 'telegram-group:-1001' })).ok);
    assert.ok((await conversations.create(owner, { id: groupAgain, at: AT, memoryScopeKey: 'telegram-group:-1001' })).ok);
    assert.ok((await conversations.create(owner, { id: privateChat, at: AT })).ok);
    const account = await memory.save(owner, { requestId: 'account-1', text: 'Panggil saya Kang Ardi' });
    const scoped = await memory.save(owner, { requestId: 'group-1', text: 'Di grup ini panggil Om Figra', scopeConversationId: group });
    assert.equal(scoped.scope, 'conversation');
    assert.equal(account.scope, undefined);
    assert.equal((await recall.notes(owner, { query: 'figra', limit: 10, conversationId: group })).items[0]?.noteId, scoped.noteId);
    assert.equal((await recall.notes(owner, { query: 'figra', limit: 10, conversationId: groupAgain })).items[0]?.noteId, scoped.noteId);
    assert.deepEqual((await recall.notes(owner, { query: 'figra', limit: 10, conversationId: privateChat })).items, []);
    assert.deepEqual((await recall.notes(owner, { query: 'figra', limit: 10 })).items, []);
    assert.deepEqual((await recall.notes(owner, { limit: 10, conversationId: group })).items.map(note => note.noteId).sort(),
      [account.noteId, scoped.noteId].sort());
    await assert.rejects(memory.save(owner, { requestId: 'private-scope', text: 'Tidak boleh', scopeConversationId: privateChat }),
      { code: 'INVALID_REQUEST' });
    const duplicate = await memory.save(owner, { requestId: 'group-2', text: 'Di grup ini panggil Om Figra', scopeConversationId: group });
    assert.equal(duplicate.noteId, scoped.noteId);
    const corrected = await memory.revise(owner, group, { requestId: 'revise-1', noteId: scoped.noteId,
      text: 'Di grup ini panggil Om Figra ya' });
    assert.equal(corrected.revision, 2); assert.equal(corrected.scope, 'conversation');
    assert.equal(corrected.text, 'Di grup ini panggil Om Figra ya');
    await assert.rejects(memory.revise(owner, privateChat, { requestId: 'revise-2', noteId: scoped.noteId, text: 'x' }), { code: 'NOT_FOUND' });
    await assert.rejects(memory.revise(owner, group, { requestId: 'revise-3', noteId: account.noteId, text: 'x' }), { code: 'NOT_FOUND' });
    const removed = await memory.revise(owner, groupAgain, { requestId: 'revise-4', noteId: scoped.noteId });
    assert.equal(removed.status, 'deleted');
    assert.equal((await recall.notes(owner, { query: 'figra', limit: 10, conversationId: group })).items.length, 0);
  } finally { await pool.end(); }
});

const conversationId = parseId('conversation', 'learning-conv');
const runId = parseId('run', 'learning-run');
const candidate = 'Gunakan hasil terbaru.';

async function completeRun(pool: SqlitePool) {
  await migrateSqlitePrototype(pool);
  const at = clock.now();
  assert.ok((await new SqliteConversationStore(pool).create(owner, { id: conversationId, at })).ok);
  assert.ok((await new SqliteRunStore(pool).create(owner, { id: runId, conversationId, at, events: [] })).ok);
  const mcp = new StubMcp(() => success({ done: true }));
  const worker = createSqliteDurableRunDriver(pool, { model: new ScriptedModel([{ result: finalText('Selesai') }], clock),
    mcp, clock, ids, validator: acceptAll, policy: executeAll, provider: 'scripted', leaseMs: 3000, heartbeatMs: 300,
    configure: async () => ({ model: 'scripted', maxModelCalls: 8, maxOutputTokens: 100, tools: [] }) });
  const store = new SqliteMessageStore(pool);
  assert.ok((await store.append(owner, conversationId, { runId, expectedRevision: 1, at,
    messages: [parseMessage({ id: 'prompt', role: 'user', content: [{ type: 'text', text: 'Check stock' }] })] })).ok);
  const result = await worker.runOnce('worker');
  assert.equal(result.kind === 'settled' && result.status, 'completed');
  return store;
}

async function statement(store: SqliteMessageStore, id: string, value: string) {
  const latest = await store.read(owner, conversationId, 0, 1);
  assert.ok(latest.ok);
  assert.ok((await store.append(owner, conversationId, { expectedRevision: latest.value.revision, at: clock.now(),
    messages: [parseMessage({ id, role: 'user', content: [{ type: 'text', text: value }] })] })).ok);
  return { conversationId, messageId: id };
}

test('SQLite learning requires fresh feedback and exact confirmation, then retires a stale promoted note', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    const messages = await completeRun(pool);
    const learning = new SqliteLearningStore(pool);
    const recall = new SqliteRecallStore(pool);
    const input = { runId, expectedRevision: 0, verdict: 'confirmed' } as const;
    const early = await learning.recordFeedback(owner, { ...input, source: { conversationId, messageId: 'prompt' } }, clock.now());
    assert.equal(early.ok ? '' : early.error.code, 'evidence_required');
    const source = await statement(messages, 'feedback', 'Hasil sudah saya periksa.');
    assert.ok((await learning.recordFeedback(owner, { ...input, source }, clock.now())).ok);
    const created = await learning.propose(owner, 'proposal-a', { runId, feedbackRevision: 1, text: candidate }, clock.now());
    assert.ok(created.ok);
    const matching = (scope: typeof owner) => recall.notes(scope, { query: candidate, limit: 10 });
    assert.equal((await matching(owner)).items.length, 0);
    assert.equal((await recall.notes(owner, { limit: 10 })).items.length, 0);
    const review = { expectedRevision: 1, digest: created.value.digest, decision: 'accept' } as const;
    const vague = await learning.review(owner, 'proposal-a', { ...review, confirmation: source }, 'promoted', clock.now());
    assert.equal(vague.ok ? '' : vague.error.code, 'evidence_required');
    const confirmation = await statement(messages, 'confirmed', candidate);
    const attempts = await Promise.all(['promoted', 'competing'].map(note =>
      learning.review(owner, 'proposal-a', { ...review, confirmation }, note, clock.now())));
    const winner = attempts.filter(item => item.ok);
    assert.equal(winner.length, 1);
    const accepted = winner[0];
    assert.ok(accepted?.ok);
    const noteId = accepted.value.noteId;
    assert.ok(noteId);
    assert.equal((await recall.notes(owner, { limit: 10 })).items[0]?.text, candidate);
    assert.equal((await matching(owner)).items[0]?.text, candidate);
    assert.equal((await matching(other)).items.length, 0);
    assert.equal((await learning.get(other, 'proposal-a')).ok, false);
    const changed = await statement(messages, 'disputed', 'Koreksi hasil sebelumnya.');
    assert.ok((await learning.recordFeedback(owner, { ...input, expectedRevision: 1, verdict: 'disputed', source: changed }, clock.now())).ok);
    const stale = await learning.get(owner, 'proposal-a');
    assert.ok(stale.ok);
    assert.equal(stale.value.status, 'stale');
    const retired = await recall.get(owner, noteId);
    assert.ok(retired.ok);
    assert.equal(retired.value.status, 'deleted');
    assert.equal((await matching(owner)).items.length, 0);
    const audit = await learning.changes(owner, 'proposal-a', 10);
    assert.ok(audit.ok);
    assert.deepEqual(audit.value.items.map(change => change.status), ['stale', 'accepted', 'pending']);
  } finally { await pool.end(); }
});
