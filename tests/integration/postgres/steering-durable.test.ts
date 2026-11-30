import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDatabase } from './database.js';
import { http, request, newConversation, start, field } from './http-fixtures.js';
import { driver } from './durable-fixtures.js';
import { owner } from './fixtures.js';
import { StubMcp, callsOf, finalText, success } from '../../unit/runtime/harness.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { PostgresRunSteering } from '../../../src/adapters/persistence/postgres/run-steering.js';
import { PostgresCheckpointReader } from '../../../src/adapters/persistence/postgres/checkpoint-reader.js';
import type { RunSteeringReader } from '../../../src/contracts/state/steering.js';
import type { IsolatedDatabase } from './database.js';
type SqlPool = IsolatedDatabase['pool'];

const body = (inputId: string, text: string) => ({ inputId, input: { content: [{ type: 'text', text }] } });
const url = (runId: string) => `/api/v1/runs/${runId}/steer`;

async function history(pool: SqlPool, conversationId: string) {
  const result = await pool.query(`SELECT role, content->0->>'text' AS text FROM viper_engine.messages
    WHERE conversation_id = $1 ORDER BY position`, [conversationId]);
  return result.rows.map(row => `${row.role}:${row.text ?? ''}`);
}
async function terminalEvents(pool: SqlPool, runId: string) {
  const result = await pool.query(`SELECT type FROM viper_engine.run_events WHERE run_id = $1
    AND type IN ('run.completed', 'run.partial', 'run.failed', 'run.cancelled') ORDER BY sequence`, [runId]);
  return result.rows.map(row => String(row.type));
}

test('steering while a tool is in flight never conflicts with the run: the tool settles and the next model call sees both', async () => {
  const db = await createDatabase(); const app = http(db.pool);
  try {
    const conversationId = await newConversation(app); const id = field(await start(app, conversationId), 'runId');
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const inTool = new Promise<void>(resolve => { entered = resolve; });
    const mcp = new StubMcp(async () => { entered(); await gate; return success({ rows: 3 }); });
    const worker = await driver(db.pool, [callsOf(['slow-call', 'lookup']), finalText('3 rows, as a table')],
      { mcp, steeringInputs: new PostgresRunSteering(db.pool) });
    const running = worker.driver.runOnce('steer-in-flight');
    await inTool;
    const accepted = await request(app, 'POST', url(id), body('steer-flight', 'Show it as a table'), { status: 202, schema: 'SteerAccepted' });
    assert.equal(accepted['status'], 'running');
    release();
    const result = await running;
    assert.ok(result.kind === 'settled' && result.status === 'completed', JSON.stringify(result));
    const call = await db.pool.query('SELECT status FROM viper_engine.tool_calls WHERE run_id = $1', [id]);
    assert.equal(call.rows[0].status, 'succeeded', 'the in-flight call keeps its confirmed outcome');
    assert.deepEqual(worker.model.requests[1]?.messages.slice(-2).map(message => message.role), ['tool', 'user']);
    assert.deepEqual((await history(db.pool, conversationId)).slice(-3), ['tool:{"rows":3}', 'user:Show it as a table', 'assistant:3 rows, as a table']);
    assert.deepEqual(await terminalEvents(db.pool, id), ['run.completed']);
  } finally { await app.close(); await db.drop(); }
});

test('a message that arrives between the final check and the stop commit makes the holder yield; the next delivery answers it', async () => {
  const db = await createDatabase(); const app = http(db.pool);
  try {
    const conversationId = await newConversation(app); const id = field(await start(app, conversationId), 'runId');
    const real = new PostgresRunSteering(db.pool); let reads = 0;
    const racing: RunSteeringReader = { pending: async (scope, runId, limit) => {
      const found = await real.pending(scope, runId, limit); reads += 1;
      if (reads === 2) await request(app, 'POST', url(id), body('steer-race', 'Add a summary'), { status: 202 });
      return found;
    } };
    const first = await driver(db.pool, [finalText('Draft')], { steeringInputs: racing });
    const yielded = await first.driver.runOnce('steer-race-first');
    assert.equal(yielded.kind, 'yielded', JSON.stringify(yielded));
    assert.equal(reads, 2, 'checked before the model call and again at the answer');
    const run = await db.pool.query('SELECT status, lease_owner FROM viper_engine.runs WHERE id = $1', [id]);
    assert.equal(run.rows[0].status, 'running', 'the stop was refused, the run stays live');
    assert.equal(run.rows[0].lease_owner, null, 'the lease is released for the next delivery');
    assert.deepEqual(await terminalEvents(db.pool, id), []);

    const next = await driver(db.pool, [finalText('Draft with a summary')], { steeringInputs: real });
    const result = await next.driver.runOnce('steer-race-next');
    assert.ok(result.kind === 'settled' && result.status === 'completed', JSON.stringify(result));
    assert.deepEqual(next.model.requests[0]?.messages.slice(-2).map(message => message.role), ['assistant', 'user']);
    assert.deepEqual(await history(db.pool, conversationId),
      ['user:Perform this task', 'assistant:Draft', 'user:Add a summary', 'assistant:Draft with a summary']);
    assert.deepEqual(await terminalEvents(db.pool, id), ['run.completed']);
    const settled = await db.pool.query('SELECT outcome FROM viper_engine.run_steering_inputs WHERE run_id = $1', [id]);
    assert.deepEqual(settled.rows.map(row => row.outcome), ['consumed']);
  } finally { await app.close(); await db.drop(); }
});

test('settled steering rows are immutable and cannot be deleted', async () => {
  const db = await createDatabase(); const app = http(db.pool);
  try {
    const id = field(await start(app, await newConversation(app)), 'runId');
    const messageId = field(await request(app, 'POST', url(id), body('steer-imm', 'note'), { status: 202 }), 'messageId');
    await assert.rejects(db.pool.query(`UPDATE viper_engine.run_steering_inputs SET input_id = 'x' WHERE message_id = $1`, [messageId]));
    const worker = await driver(db.pool, [finalText('ok')], { steeringInputs: new PostgresRunSteering(db.pool) });
    await worker.driver.runOnce('steer-imm');
    await assert.rejects(db.pool.query(`UPDATE viper_engine.run_steering_inputs SET outcome = 'discarded' WHERE message_id = $1`, [messageId]));
    await assert.rejects(db.pool.query('DELETE FROM viper_engine.run_steering_inputs WHERE message_id = $1', [messageId]));
    await assert.rejects(db.pool.query(`INSERT INTO viper_engine.run_steering_inputs (message_id, run_id, actor_id, app_id, tenant_key, input_id, message, created_at)
      VALUES ('m-x', $1, 'actor-a', 'app-a', '', 'in-x', '{"id":"m-x","role":"assistant","content":[]}', now())`, [id]), 'only user messages');
  } finally { await app.close(); await db.drop(); }
});

test('a bounded history window never starts inside the run being loaded, even after many steering turns', async () => {
  const db = await createDatabase(); const app = http(db.pool); const previous = process.env['VIPER_MAX_CHAT_BUBBLES'];
  try {
    const conversationId = await newConversation(app); const id = field(await start(app, conversationId), 'runId');
    for (const index of [1, 2, 3]) await request(app, 'POST', url(id), body(`steer-w${index}`, `turn ${index}`), { status: 202 });
    const worker = await driver(db.pool, [finalText('All turns handled')], { steeringInputs: new PostgresRunSteering(db.pool) });
    await worker.driver.runOnce('steer-window');
    process.env['VIPER_MAX_CHAT_BUBBLES'] = '2';
    const loaded = await new PostgresCheckpointReader(db.pool).load(owner, parseId('run', id));
    assert.ok(loaded.ok);
    assert.deepEqual(loaded.value.history.map(message => message.role), ['user', 'user', 'user', 'user', 'assistant'],
      'the run prompt and every steering turn stay in the window');
  } finally {
    if (previous === undefined) delete process.env['VIPER_MAX_CHAT_BUBBLES']; else process.env['VIPER_MAX_CHAT_BUBBLES'] = previous;
    await app.close(); await db.drop();
  }
});

test('a message queued while the model writes its answer is answered in the same delivery, durably back in the model phase', async () => {
  const db = await createDatabase(); const app = http(db.pool);
  try {
    const conversationId = await newConversation(app); const id = field(await start(app, conversationId), 'runId');
    let posted = false;
    const worker = await driver(db.pool, [finalText('Answer'), finalText('Answer, in Indonesian')], {
      steeringInputs: new PostgresRunSteering(db.pool),
      onEvent: async event => {
        if (posted || event.type !== 'message_appended' || event.decision !== 'final') return;
        posted = true;
        await request(app, 'POST', url(id), body('steer-final', 'In Indonesian please'), { status: 202 });
      },
    });
    const result = await worker.driver.runOnce('steer-final');
    assert.ok(result.kind === 'settled' && result.status === 'completed', JSON.stringify(result));
    assert.equal(worker.model.requests.length, 2);
    assert.deepEqual(await history(db.pool, conversationId),
      ['user:Perform this task', 'assistant:Answer', 'user:In Indonesian please', 'assistant:Answer, in Indonesian']);
    assert.deepEqual(await terminalEvents(db.pool, id), ['run.completed']);
    const steps = await db.pool.query(`SELECT decision_kind AS decision FROM viper_engine.run_steps WHERE run_id = $1 ORDER BY step_index`, [id]);
    assert.deepEqual(steps.rows.map(row => row.decision), ['final', 'final']);
  } finally { await app.close(); await db.drop(); }
});
