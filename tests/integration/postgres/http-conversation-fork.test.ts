import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDatabase } from './database.js';
import { http, request, newConversation, start, errorCode } from './http-fixtures.js';

type Row = { id: string; role: string; toolCalls?: unknown; toolCallId?: string; content: unknown };

/** A finished exchange with a tool step: user, assistant(tool call), tool, final answer, user, final answer. */
async function seed(pool: import('../../../src/adapters/persistence/postgres/sql-client.js').SqlPool, conversationId: string) {
  await pool.query(`UPDATE viper_engine.runs SET status = 'completed', revision = revision + 1 WHERE conversation_id = $1`, [conversationId]);
  const rows: [string, string, unknown, unknown, string | null, string | null][] = [
    ['m-call', 'assistant', [{ type: 'text', text: 'checking' }], [{ id: 'call-1', name: 'look', arguments: {} }], null, null],
    ['m-tool', 'tool', [{ type: 'text', text: 'ok' }], null, 'call-1', 'success'],
    ['m-final', 'assistant', [{ type: 'text', text: 'First answer' }], null, null, null],
    ['m-user2', 'user', [{ type: 'text', text: 'Another question' }], null, null, null],
    ['m-final2', 'assistant', [{ type: 'text', text: 'Second answer' }], null, null, null],
  ];
  for (const [id, role, content, calls, toolCallId, outcome] of rows) {
    await pool.query(`INSERT INTO viper_engine.messages (id, actor_id, app_id, tenant_key, conversation_id, run_id, position, role, content,
        tool_calls, tool_call_id, outcome, created_at)
      SELECT $2, actor_id, app_id, tenant_key, id, NULL, next_message_position + 1, $3, $4, $5, $6, $7, now() FROM viper_engine.conversations WHERE id = $1`,
    [conversationId, id, role, JSON.stringify(content), calls === null ? null : JSON.stringify(calls), toolCallId, outcome]);
    await pool.query('UPDATE viper_engine.conversations SET next_message_position = next_message_position + 1, revision = revision + 1 WHERE id = $1', [conversationId]);
  }
}

test('fork copies the history up to a final answer into a new owned conversation; the source is unchanged', async () => {
  const db = await createDatabase(); const app = http(db.pool);
  try {
    const source = await newConversation(app); await start(app, source, 'key-f'); await seed(db.pool, source);
    const forked = await request(app, 'POST', `/api/v1/conversations/${source}/fork`, { untilMessageId: 'm-final' }, { status: 201, schema: 'ConversationForked' });
    assert.equal(forked['forkedFrom'], source);
    assert.equal(forked['copied'], 4);
    assert.equal(forked['title'], 'Cabang · Test');
    const branch = String(forked['conversationId']);
    const copy = (await request(app, 'GET', `/api/v1/conversations/${branch}`, undefined, { status: 200 }))['messages'] as Row[];
    assert.deepEqual(copy.map(message => message.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.ok(copy.every(message => !message.id.startsWith('m-')), 'copies get new ids');
    assert.equal(JSON.stringify(copy.at(-1)!.content), JSON.stringify([{ type: 'text', text: 'First answer' }]));
    const original = (await request(app, 'GET', `/api/v1/conversations/${source}`, undefined, { status: 200 }))['messages'] as Row[];
    assert.equal(original.length, 6, 'source unchanged');
    await start(app, branch, 'key-branch'); // the branch continues like any conversation

    const named = await request(app, 'POST', `/api/v1/conversations/${source}/fork`, { untilMessageId: 'm-final2', title: 'Coba jalur B' }, { status: 201 });
    assert.equal(named['title'], 'Coba jalur B');
    assert.equal(named['copied'], 6);
  } finally { await app.close(); await db.drop(); }
});

test('fork refuses a cut inside a tool step, an unknown message and another owner', async () => {
  const db = await createDatabase(); const app = http(db.pool);
  try {
    const source = await newConversation(app); await start(app, source, 'key-r'); await seed(db.pool, source);
    for (const until of ['m-call', 'm-tool', 'm-user2']) {
      const refused = await request(app, 'POST', `/api/v1/conversations/${source}/fork`, { untilMessageId: until }, { status: 400 });
      assert.equal(errorCode(refused), 'INVALID_REQUEST', until);
    }
    await request(app, 'POST', `/api/v1/conversations/${source}/fork`, { untilMessageId: 'missing' }, { status: 404 });
    await request(app, 'POST', `/api/v1/conversations/${source}/fork`, { untilMessageId: 'm-final' }, { token: 'other', status: 404 });
    await request(app, 'POST', `/api/v1/conversations/${source}/fork`, {}, { status: 400 });
    const page = await request(app, 'GET', '/api/v1/conversations', undefined, { status: 200 });
    assert.equal((page['items'] as unknown[]).length, 1, 'refused forks create nothing');
  } finally { await app.close(); await db.drop(); }
});
