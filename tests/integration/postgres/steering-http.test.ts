import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDatabase } from './database.js';
import { http, request, newConversation, start, field, errorCode } from './http-fixtures.js';
import { driver } from './durable-fixtures.js';
import { callsOf, decided, finalText } from '../../unit/runtime/harness.js';
import { parseJsonObject } from '../../../src/contracts/messages/json.js';
import { PostgresRunSteering } from '../../../src/adapters/persistence/postgres/run-steering.js';
import { MAX_PENDING_STEERING } from '../../../src/contracts/state/steering.js';
import type { IsolatedDatabase } from './database.js';
type SqlPool = IsolatedDatabase['pool'];

const body = (inputId: string, text: string) => ({ inputId, input: { content: [{ type: 'text', text }] } });
const url = (runId: string) => `/api/v1/runs/${runId}/steer`;
const steering = (pool: SqlPool) => ({ steeringInputs: new PostgresRunSteering(pool) });
const approvals = { policy: { decide: () => 'requires_approval' as const } };

async function inputs(pool: SqlPool, runId: string) {
  const result = await pool.query('SELECT message_id, outcome FROM viper_engine.run_steering_inputs WHERE run_id = $1 ORDER BY seq', [runId]);
  return result.rows.map(row => ({ id: String(row.message_id), outcome: row.outcome as string | null }));
}
async function history(pool: SqlPool, conversationId: string) {
  const result = await pool.query(`SELECT role, content->0->>'text' AS text, run_id FROM viper_engine.messages
    WHERE conversation_id = $1 ORDER BY position`, [conversationId]);
  return result.rows.map(row => `${row.role}:${row.text ?? ''}`);
}

test('HTTP steering is owner-scoped and deduplicated; the worker appends it before the first model call', async () => {
  const db = await createDatabase(); const app = http(db.pool);
  try {
    const conversationId = await newConversation(app); const id = field(await start(app, conversationId), 'runId');
    const steer = body('steer-a', 'Use a table');
    assert.equal(errorCode(await request(app, 'POST', url(id), steer, { token: 'other', status: 404 })), 'NOT_FOUND');
    const [one, two] = await Promise.all([1, 2].map(() => request(app, 'POST', url(id), steer, { status: 202, schema: 'SteerAccepted' })));
    assert.deepEqual(one, two);
    assert.equal(one?.['status'], 'queued');
    const changed = await request(app, 'POST', url(id), body('steer-a', 'Something else'), { status: 409 });
    assert.equal(errorCode(changed), 'IDEMPOTENCY_CONFLICT');
    const messageId = field(one!, 'messageId');
    assert.deepEqual(await inputs(db.pool, id), [{ id: messageId, outcome: null }]);
    assert.deepEqual(await history(db.pool, conversationId), ['user:Perform this task'], 'the API never writes the conversation');
    const snapshot = await request(app, 'GET', `/api/v1/conversations/${conversationId}`, undefined, { status: 200, schema: 'ConversationSnapshot' });
    const prompt = await db.pool.query('SELECT id FROM viper_engine.messages WHERE conversation_id = $1 ORDER BY position LIMIT 1', [conversationId]);
    assert.deepEqual(snapshot['activeRun'], { id, status: 'queued', revision: 1, firstMessageId: prompt.rows[0].id });

    const worker = await driver(db.pool, [finalText('Table done')], steering(db.pool));
    const result = await worker.driver.runOnce('steer-queued');
    assert.ok(result.kind === 'settled' && result.status === 'completed', JSON.stringify(result));
    assert.deepEqual(worker.model.requests[0]?.messages.slice(-2).map(message => message.role), ['user', 'user']);
    assert.deepEqual(await inputs(db.pool, id), [{ id: messageId, outcome: 'consumed' }]);
    assert.deepEqual(await history(db.pool, conversationId), ['user:Perform this task', 'user:Use a table', 'assistant:Table done']);
    const owned = await db.pool.query('SELECT run_id FROM viper_engine.messages WHERE id = $1', [messageId]);
    assert.equal(owned.rows[0].run_id, id, 'the steering message belongs to the run that consumed it');
    const event = await db.pool.query(`SELECT count(*)::int AS n FROM viper_engine.run_events
      WHERE run_id = $1 AND type = 'message.completed' AND payload->>'messageId' = $2`, [id, messageId]);
    assert.equal(event.rows[0].n, 1, 'clients see the steering message in the run event stream');
    assert.equal(errorCode(await request(app, 'POST', url(id), body('steer-late', 'Too late'), { status: 409 })), 'INVALID_STATE');
    assert.deepEqual(await request(app, 'POST', url(id), steer, { status: 202 }), one, 'a retry after completion replays the receipt');
  } finally { await app.close(); await db.drop(); }
});

test('HTTP steering during an approval wait joins after the approved call, before the next model call', async () => {
  const db = await createDatabase(); const app = http(db.pool);
  try {
    const conversationId = await newConversation(app); const id = field(await start(app, conversationId), 'runId');
    const first = await driver(db.pool, [callsOf(['steer-call', 'lookup', { count: 1 }])], { ...approvals, ...steering(db.pool) });
    await first.driver.runOnce('steer-approval-pause');
    const waiting = await request(app, 'POST', url(id), body('steer-b', 'Then email it'), { status: 202, schema: 'SteerAccepted' });
    assert.equal(waiting['status'], 'waiting_for_approval');
    const snapshot = await request(app, 'GET', `/api/v1/runs/${id}`, undefined, { status: 200 });
    const approval = parseJsonObject((snapshot['pendingApprovals'] as readonly unknown[])[0]);
    await request(app, 'POST', `/api/v1/approvals/${field(approval, 'approvalId')}/decision`,
      { expectedRevision: approval['revision'], proposal: approval['proposal'], decision: 'accept' }, { status: 200 });
    const next = await driver(db.pool, [finalText('Looked up and emailed')], { ...approvals, ...steering(db.pool) });
    const result = await next.driver.runOnce('steer-approval-resume');
    assert.ok(result.kind === 'settled' && result.status === 'completed', JSON.stringify(result));
    assert.equal(next.mcp.calls.length, 1);
    assert.deepEqual(next.model.requests[0]?.messages.slice(-2).map(message => message.role), ['tool', 'user']);
    assert.deepEqual((await history(db.pool, conversationId)).slice(-2), ['user:Then email it', 'assistant:Looked up and emailed']);
    assert.deepEqual((await inputs(db.pool, id)).map(input => input.outcome), ['consumed']);
  } finally { await app.close(); await db.drop(); }
});

test('HTTP steering refuses a question wait, is bounded per run and is discarded when the run is cancelled', async () => {
  const db = await createDatabase(); const app = http(db.pool);
  try {
    const askedConversation = await newConversation(app); const asked = field(await start(app, askedConversation), 'runId');
    const question = await driver(db.pool, [decided({ kind: 'needs_input', question: 'Which item?' })], steering(db.pool));
    await question.driver.runOnce('steer-question');
    const refused = await request(app, 'POST', url(asked), body('steer-q', 'item-a'), { status: 409 });
    assert.equal(errorCode(refused), 'INVALID_STATE', 'a pending question is answered through /inputs');

    const conversationId = await newConversation(app); const id = field(await start(app, conversationId, 'key-2'), 'runId');
    for (let index = 0; index < MAX_PENDING_STEERING; index += 1) {
      await request(app, 'POST', url(id), body(`steer-${index}`, `note ${index}`), { status: 202 });
    }
    const limited = await request(app, 'POST', url(id), body('steer-over', 'one too many'), { status: 429 });
    assert.equal(errorCode(limited), 'RATE_LIMITED');
    await request(app, 'POST', `/api/v1/runs/${id}/cancel`, {}, { status: 202 });
    assert.equal(errorCode(await request(app, 'POST', url(id), body('steer-after-cancel', 'x'), { status: 409 })), 'INVALID_STATE');
    const worker = await driver(db.pool, [], steering(db.pool));
    const result = await worker.driver.runOnce('steer-cancel');
    assert.ok(result.kind === 'settled' && result.status === 'cancelled', JSON.stringify(result));
    const settled = await inputs(db.pool, id);
    assert.equal(settled.length, MAX_PENDING_STEERING);
    assert.ok(settled.every(input => input.outcome === 'discarded'));
    assert.deepEqual(await history(db.pool, conversationId), ['user:Perform this task'], 'discarded messages never enter history');
  } finally { await app.close(); await db.drop(); }
});
