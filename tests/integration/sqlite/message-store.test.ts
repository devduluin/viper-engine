import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transactionPool } from '../../../src/adapters/persistence/postgres/journal-commands.js';
import { SqliteRunLeaseStore } from '../../../src/adapters/persistence/sqlite/lease-store.js';
import { MESSAGE_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/message-schema.js';
import { SqliteMessageStore } from '../../../src/adapters/persistence/sqlite/message-store.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { SqliteRunEventReader } from '../../../src/adapters/persistence/sqlite/run-event-reader.js';
import { RUN_SPIKE_SCHEMA } from '../../../src/adapters/persistence/sqlite/run-schema.js';
import { SqliteConversationStore, SqliteRunStore } from '../../../src/adapters/persistence/sqlite/run-store.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { AT, event, other, owner } from '../postgres/fixtures.js';

const conversation = parseId('conversation', 'conv-messages');
const run = parseId('run', 'run-messages');
const second = parseId('run', 'run-second');
const user = (id: string) => parseMessage({ id, role: 'user', content: [{ type: 'text', text: id }] });
const ask = (id: string, call: string) => parseMessage({ id, role: 'assistant', content: [], toolCalls: [{ id: call, name: 'inv__lookup', arguments: {} }] });
const answer = (id: string, call: string) => parseMessage({ id, role: 'tool', toolCallId: call, outcome: 'success', content: [{ type: 'text', text: 'OK' }] });
const code = (result: { ok: boolean; error?: { code: string } }) => result.ok ? 'ok' : result.error?.code;

async function setup(pool: SqlitePool) {
  await pool.migrate(RUN_SPIKE_SCHEMA);
  await pool.migrate(MESSAGE_SPIKE_SCHEMA);
  assert.ok((await new SqliteConversationStore(pool).create(owner, { id: conversation, at: AT })).ok);
  const runs = new SqliteRunStore(pool, () => AT);
  for (const id of [run, second]) {
    assert.ok((await runs.create(owner, { id, conversationId: conversation, at: AT, events: [] })).ok);
  }
  return new SqliteMessageStore(pool, () => AT);
}

test('message append scopes reads, checks revisions, and binds a tool result to its original run', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    const store = await setup(pool);
    const initial = { expectedRevision: 1, at: AT, runId: run, messages: [user('m-user'), ask('m-call', 'call-1')] };
    assert.deepEqual(await store.append(owner, conversation, initial), { ok: true, value: { revision: 2, positions: [1, 2] } });
    assert.equal(code(await store.append(owner, conversation, initial)), 'revision_conflict');
    const result = { ...initial, expectedRevision: 2, messages: [answer('m-tool', 'call-1')] };
    assert.equal(code(await store.append(owner, conversation, { ...result, runId: second })), 'invalid_transition');
    assert.equal(code(await store.append(other, conversation, result)), 'not_found');
    assert.equal(code(await store.append(owner, conversation, result)), 'ok');
    assert.equal(code(await store.append(owner, conversation, { ...result, expectedRevision: 3 })), 'invalid_transition');
    assert.equal(code(await store.read(other, conversation, 0, 2)), 'not_found');
    const page = await store.read(owner, conversation, 1, 2);
    assert.ok(page.ok);
    assert.equal(page.value.revision, 3);
    assert.deepEqual(page.value.messages.map(row => [row.position, row.message.id]), [[2, 'm-call'], [3, 'm-tool']]);
  } finally { await pool.end(); }
});

test('messages, revision and events share the outer transaction and reject a stale lease', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    const store = await setup(pool);
    const claim = await new SqliteRunLeaseStore(pool, () => AT).claimNext('worker', AT, 1000);
    assert.ok(claim && claim.runId === run);
    const input = { runId: run, expectedRevision: 1, at: AT, messages: [user('m-composite')], events: [event('message.completed')] };
    assert.equal(code(await store.append(owner, conversation, input)), 'lease_lost');
    await assert.rejects(pool.transaction(async tx => {
      const bound = new SqliteMessageStore(transactionPool(tx), () => AT);
      assert.ok((await bound.append(owner, conversation, { ...input, lease: claim.lease })).ok);
      throw new Error('journal rolls back later command');
    }), /journal rolls back/);
    assert.deepEqual(await store.read(owner, conversation, 0, 2), { ok: true, value: { revision: 1, messages: [] } });
    const events = new SqliteRunEventReader(pool);
    assert.deepEqual(await events.readAfter(owner, run, 0, 2), { ok: true, value: [] });
    assert.ok((await store.append(owner, conversation, { ...input, lease: claim.lease })).ok);
    const committed = await events.readAfter(owner, run, 0, 2);
    assert.ok(committed.ok && committed.value[0]?.eventId === input.events[0]?.eventId);
  } finally { await pool.end(); }
});

test('imported history (branching) may hold assistant/tool messages without a run; plain appends still may not; pairing still applies', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  try {
    const store = await setup(pool);
    const copied = [user('c-user'), ask('c-call', 'call-c'), answer('c-tool', 'call-c'), parseMessage({ id: 'c-final', role: 'assistant', content: [{ type: 'text', text: 'done' }] })];
    assert.equal(code(await store.append(owner, conversation, { expectedRevision: 1, at: AT, messages: copied })), 'invalid_transition');
    const orphan = [answer('c-orphan', 'call-x')];
    assert.equal(code(await store.append(owner, conversation, { expectedRevision: 1, at: AT, messages: orphan, imported: true })), 'invalid_transition');
    assert.deepEqual(await store.append(owner, conversation, { expectedRevision: 1, at: AT, messages: copied, imported: true }),
      { ok: true, value: { revision: 2, positions: [1, 2, 3, 4] } });
    const read = await store.read(owner, conversation, 0, 10);
    assert.ok(read.ok);
    assert.deepEqual(read.value.messages.map(row => row.message.id), ['c-user', 'c-call', 'c-tool', 'c-final']);
  } finally { await pool.end(); }
});
