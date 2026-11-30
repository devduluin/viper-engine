import assert from 'node:assert/strict';
import test from 'node:test';
import { createDatabase } from './database.js';
import { driver, setupRun } from './durable-fixtures.js';
import { callsOf, finalText, StubMcp } from '../../unit/runtime/harness.js';
import { createUserMemory } from '../../../src/bootstrap/user-memory.js';
import { owner } from './fixtures.js';
import { assertMessageHistory } from '../../../src/contracts/messages/history.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';

test('durable native memory search/proposal persist paired messages without MCP writes', async () => {
  const db = await createDatabase();
  try {
    const memory = createUserMemory(db.pool);
    await memory.save(owner, { requestId: 'preference', text: 'Laporan dalam bahasa Indonesia' });
    const run = await setupRun(db.pool, 'memory-native');
    const h = await driver(db.pool, [callsOf(['m1', 'viper_memory_search', { query: 'laporan' }]),
      callsOf(['m2', 'viper_memory_suggest', { text: 'Saya suka laporan singkat', reason: 'Permintaan pengguna' }]), finalText('Silakan review')],
    { userMemory: memory, mcp: new StubMcp(() => assert.fail('not MCP')) });
    const result = await h.driver.runOnce('memory-native');
    assert.ok(result.kind === 'settled' && result.status === 'completed', JSON.stringify(result));
    const rows = await db.pool.query('SELECT id, role, tool_call_id, tool_calls, content, outcome FROM viper_engine.messages WHERE run_id=$1 ORDER BY position', [run.runId]);
    assert.deepEqual(rows.rows.map(row => row.role), ['assistant', 'tool', 'assistant', 'tool', 'assistant']);
    const messages = rows.rows.map(row => parseMessage({ id: row.id, role: row.role, content: row.content,
      ...(row.role === 'tool' ? { toolCallId: row.tool_call_id, outcome: row.outcome } : {}),
      ...(row.tool_calls === null ? {} : { toolCalls: row.tool_calls }) }));
    assertMessageHistory(messages, { allowPendingToolCalls: false });
    assert.match(JSON.stringify(messages), /Laporan dalam bahasa Indonesia/);
    assert.match(JSON.stringify(messages), /viper_memory_suggestion_v1/);
    assert.equal((await memory.list(owner)).items.length, 1, 'model proposal never saved');
    assert.equal((await db.pool.query('SELECT id FROM viper_engine.tool_calls WHERE run_id=$1', [run.runId])).rowCount, 0);
    const noWork = await h.driver.runOnce('memory-native-again'); assert.equal(noWork.kind, 'idle');
  } finally { await db.drop(); }
});
