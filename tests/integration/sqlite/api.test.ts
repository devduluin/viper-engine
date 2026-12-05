import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SignedApiCursors } from '../../../src/adapters/http/cursors.js';
import { loadRunInstructions } from '../../../src/adapters/persistence/sqlite/api-control.js';
import { SqliteEventReplay } from '../../../src/adapters/persistence/sqlite/event-replay.js';
import { SqliteMessageStore } from '../../../src/adapters/persistence/sqlite/message-store.js';
import { migrateSqlitePrototype } from '../../../src/adapters/persistence/sqlite/migrate.js';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { SqliteRunStore } from '../../../src/adapters/persistence/sqlite/run-store.js';
import { EngineApi } from '../../../src/application/api/service.js';
import { sqliteApiDatabase } from '../../../src/bootstrap/api-database-sqlite.js';
import { eventReplayFromStore } from '../../../src/bootstrap/event-replay.js';
import { ApiFailure } from '../../../src/contracts/api/failure.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { createHttpServer } from '../../../src/entrypoints/http/server.js';
import { ids } from '../postgres/durable-fixtures.js';
import { AT, event, other, owner } from '../postgres/fixtures.js';
import { errorCode, field, newConversation, request, secret, start } from '../postgres/http-fixtures.js';

function http(pool: SqlitePool, now = () => AT) {
  const clock = { now };
  const cursors = new SignedApiCursors(secret, clock, 60000);
  const api = new EngineApi({ database: sqliteApiDatabase(pool, clock.now), clock, ids,
    cursors, requestBytes: 262144, eventBytes: 262144,
    idempotencyRetentionSeconds: 86400, eventRetentionSeconds: 60, eventReplay: true,
    authorizeServer: async () => 'ready' });
  return createHttpServer(api, { requestBytes: 262144, authenticate: async token => token === 'owner' ? owner : other,
    replay: eventReplayFromStore(new SqliteEventReplay(pool, 60, clock.now), cursors, clock, 262144) });
}

test('SQLite chat loads the latest 30 of 2400 messages, reads older pages and follows a durable append cursor', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  let now = AT;
  const app = http(pool, () => now);
  try {
    await migrateSqlitePrototype(pool);
    const id = parseId('conversation', await newConversation(app));
    const message = (n: number) => parseMessage({ id: `history-${n}`, role: 'user', content: [{ type: 'text', text: String(n) }] });
    const store = new SqliteMessageStore(pool);
    assert.ok((await store.append(owner, id, { expectedRevision: 1, at: AT,
      messages: Array.from({ length: 2400 }, (_, i) => message(i + 1)) })).ok);
    const url = `/api/v1/conversations/${id}`;
    const get = (query: string) => request(app, 'GET', `${url}?${query}`, undefined, { status: 200, schema: 'ConversationSnapshot' });
    const recent = await get('history=recent');
    assert.deepEqual(recent['messages'], Array.from({ length: 30 }, (_, i) => message(i + 2371)));
    const before = field(recent, 'olderCursor');
    const after = field(recent, 'historyCursor');
    now += 120_000; // Remains valid beyond the ordinary cursor lifetime.
    assert.deepEqual((await get(`history=before&cursor=${before}`))['messages'], Array.from({ length: 30 }, (_, i) => message(i + 2341)));
    assert.deepEqual((await get('history=status'))['messages'], []);
    assert.ok((await store.append(owner, id, { expectedRevision: 2, at: now, messages: [message(2401), message(2402)] })).ok);
    const appended = await get(`history=after&limit=1&cursor=${after}`);
    assert.deepEqual(appended['messages'], [message(2401)]);
    assert.deepEqual((await get(`history=after&cursor=${field(appended, 'nextCursor')}`))['messages'], [message(2402)]);
    assert.deepEqual((await get('limit=1'))['messages'], [message(1)]);
    assert.equal(errorCode(await request(app, 'GET', `${url}?history=after&cursor=${before}`, undefined, { status: 400 })), 'INVALID_CURSOR');
    const otherUrl = `/api/v1/conversations/${await newConversation(app)}`;
    assert.equal(errorCode(await request(app, 'GET', `${otherUrl}?history=before&cursor=${before}`, undefined, { status: 400 })), 'INVALID_CURSOR');
    await request(app, 'GET', `${url}?history=status`, undefined, { status: 404, token: 'other' });
  } finally { await app.close(); await pool.end(); }
});

test('SQLite paged chat leaves active-run output to replay and makes it available after terminal transition', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  const app = http(pool);
  try {
    await migrateSqlitePrototype(pool);
    const id = parseId('conversation', await newConversation(app));
    const url = `/api/v1/conversations/${id}`;
    const get = (query: string) => request(app, 'GET', `${url}?${query}`, undefined, { status: 200, schema: 'ConversationSnapshot' });
    const before = field(await get('history=recent'), 'historyCursor');
    const runId = parseId('run', (await start(app, id))['runId']);
    const reply = parseMessage({ id: 'latest-answer', role: 'assistant', content: [{ type: 'text', text: 'Ready' }] });
    assert.ok((await new SqliteMessageStore(pool).append(owner, id, { runId, at: AT, expectedRevision: 2, messages: [reply] })).ok);
    const recent = await get('history=recent');
    assert.equal((recent['messages'] as readonly unknown[]).length, 1);
    assert.deepEqual((await get(`history=after&cursor=${before}`))['messages'], recent['messages']);
    assert.deepEqual((await get('history=status'))['activeRun'], recent['activeRun']);
    assert.ok((await new SqliteRunStore(pool, () => AT).transition(owner, runId,
      { to: 'cancelled', expectedRevision: 1, at: AT, events: [event('run.cancelled')] })).ok);
    const page = await get(`history=after&cursor=${field(recent, 'historyCursor')}`);
    assert.equal(page['activeRun'], undefined);
    assert.deepEqual(page['messages'], [reply]);
  } finally { await app.close(); await pool.end(); }
});

test('SQLite HTTP creates and replays a run, pages conversations, and hides another owner', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  const app = http(pool);
  try {
    await migrateSqlitePrototype(pool);
    const id = await newConversation(app);
    const accepted = await start(app, id);
    assert.deepEqual(await start(app, id), accepted);
    const runId = parseId('run', accepted['runId']);
    assert.deepEqual(await loadRunInstructions(pool, owner, runId), []);
    const snapshot = await request(app, 'GET', `/api/v1/conversations/${id}`, undefined, { status: 200 });
    assert.equal(snapshot['conversationId'], id);
    assert.match(JSON.stringify(snapshot['messages']), /Perform this task/);
    const missing = await request(app, 'GET', `/api/v1/conversations/${id}`, undefined, { status: 404, token: 'other' });
    assert.equal(errorCode(missing), 'NOT_FOUND');
    const renamed = await request(app, 'POST', `/api/v1/conversations/${id}/title`, { title: 'Renamed' }, { status: 200 });
    assert.equal(renamed['title'], 'Renamed');
    const otherId = await newConversation(app);
    await start(app, otherId, 'key-2');
    const list = await request(app, 'GET', '/api/v1/conversations?limit=1', undefined, { status: 200 });
    const cursor = field(list, 'nextCursor');
    const next = await request(app, 'GET', `/api/v1/conversations?limit=1&cursor=${encodeURIComponent(cursor)}`, undefined, { status: 200 });
    assert.match(JSON.stringify([list['items'], next['items']]), new RegExp(id));
    assert.match(JSON.stringify([list['items'], next['items']]), new RegExp(otherId));
    const blocked = await request(app, 'POST', `/api/v1/conversations/${id}/delete`, {}, { status: 409 });
    assert.equal(errorCode(blocked), 'INVALID_STATE');
  } finally { await app.close(); await pool.end(); }
});

test('SQLite HTTP scopes private MCP connections and disconnects by revision', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  const app = http(pool);
  try {
    await migrateSqlitePrototype(pool);
    await pool.query(`INSERT INTO viper_engine.mcp_servers (id,app_id,tenant_key,owner_actor_id,transport,endpoint_ref,created_at_ms,updated_at_ms)
      VALUES ('server-private','app-a','','actor-a','stdio','ref:test',?,?)`, [AT, AT]);
    const opened = await request(app, 'POST', '/api/v1/mcp/connections', { serverId: 'server-private' }, { status: 201 });
    const id = field(opened, 'connectionId');
    await request(app, 'POST', '/api/v1/mcp/connections', { serverId: 'server-private' }, { status: 404, token: 'other' });
    await request(app, 'POST', `/api/v1/mcp/connections/${id}/disconnect`, { expectedRevision: 2 }, { status: 409 });
    const revoked = await request(app, 'POST', `/api/v1/mcp/connections/${id}/disconnect`, { expectedRevision: 1 }, { status: 200 });
    assert.equal(revoked['authState'], 'revoked');
    const newConnection = await request(app, 'POST', '/api/v1/mcp/connections', { serverId: 'server-private' }, { status: 201 });
    assert.notEqual(newConnection['connectionId'], id);
  } finally { await app.close(); await pool.end(); }
});

test('SQLite event replay resolves a message, enforces scope and rejects an expired cursor', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  const app = http(pool);
  try {
    await migrateSqlitePrototype(pool);
    const conversationId = parseId('conversation', await newConversation(app));
    const runId = parseId('run', (await start(app, conversationId))['runId']);
    const reply = parseMessage({ id: 'reply', role: 'assistant', content: [{ type: 'text', text: 'Ready' }] });
    assert.ok((await new SqliteMessageStore(pool).append(owner, conversationId, { runId, at: AT, expectedRevision: 2,
      messages: [reply], events: [event('message.completed', { payload: { messageId: reply.id } })] })).ok);
    let now = AT;
    const replay = new SqliteEventReplay(pool, 60, () => now);
    assert.equal((await replay.read(owner, runId, undefined, 1)).lastEventSequence, 2);
    const page = await replay.read(owner, runId, 1, 1);
    assert.equal(page.items[0]?.message?.id, 'reply');
    await assert.rejects(replay.read(other, runId, 0, 2), { code: 'NOT_FOUND' });
    await assert.rejects(replay.read(owner, runId, 3, 2), { code: 'INVALID_CURSOR' });
    now = AT + 60001;
    await assert.rejects(replay.read(owner, runId, 1, 1), (error: unknown) =>
      error instanceof ApiFailure && error.code === 'EVENT_CURSOR_EXPIRED' && error.recovery?.action === 'fetch_snapshot');
    assert.deepEqual((await replay.read(owner, runId, 2, 1)).items, []);
  } finally { await app.close(); await pool.end(); }
});

test('SQLite-backed SSE resumes a terminal stream after a signed cursor', async () => {
  const pool = new SqlitePool({ engine: ':memory:' });
  const app = http(pool);
  try {
    await migrateSqlitePrototype(pool);
    const conversationId = await newConversation(app);
    const runId = parseId('run', (await start(app, conversationId))['runId']);
    assert.ok((await new SqliteRunStore(pool, () => AT).transition(owner, runId,
      { to: 'cancelled', expectedRevision: 1, at: AT, events: [event('run.cancelled')] })).ok);
    const url = `/api/v1/runs/${runId}/events`;
    const cursors = new SignedApiCursors(secret, { now: () => AT }, 60000);
    const after = cursors.issue(owner, 'event', runId, '1');
    const resumed = await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer owner', 'last-event-id': after } });
    assert.equal(resumed.statusCode, 200, resumed.body);
    assert.match(resumed.headers['content-type'] ?? '', /^text\/event-stream/);
    assert.match(resumed.body, /"type":"run.cancelled"/);
    assert.doesNotMatch(resumed.body, /"type":"run.queued"/);
    const foreign = await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer other', 'last-event-id': after } });
    assert.equal(foreign.statusCode, 404);
  } finally { await app.close(); await pool.end(); }
});
