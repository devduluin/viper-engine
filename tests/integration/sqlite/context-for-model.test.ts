import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { migrateDatabase, openSqliteDatabase } from '../../../src/bootstrap/database.js';
import { startEngineHost } from '../../../src/bootstrap/operations/host.js';
import { parseJsonObject } from '../../../src/contracts/messages/json.js';
import { ScriptedModel } from '../../support/agent/scripted-model.js';
import { executeAll, finalText } from '../../unit/runtime/harness.js';
import { owner } from '../postgres/fixtures.js';
import { clock } from '../postgres/durable-fixtures.js';

const credential = async () => ({ ok: true, credential: { kind: 'none' } } as const);

test('contextForModel: a new run stores the context budget of the model it is pinned to', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-context-'));
  const pool = await openSqliteDatabase({ engine: path.join(dir, 'engine.db') });
  const asked: string[] = [];
  try {
    await migrateDatabase(pool);
    const host = await startEngineHost(pool, {
      engine: { model: { provider: 'qwen', model: 'small-window', gateway: new ScriptedModel([{ result: finalText('ok') }], clock) },
        credentials: { resolve: credential, refresh: credential }, resolveEndpoint: () => { throw new Error('no MCP'); },
        connections: async () => [], policy: executeAll, clock,
        context: { windowTokens: 200000, recentTurns: 4 },
        contextForModel: ({ provider, model }) => { asked.push(`${provider}/${model}`);
          return { windowTokens: 50000, compactAtTokens: 30000, toolRecallCompactAtTokens: 20000, toolRecallBytes: 2048 }; } },
      http: { authenticate: async (value: string) => value === 'local' ? owner : undefined, authorizeServer: async () => false as const,
        cursorSecret: Buffer.alloc(32, 5) },
      listen: { host: '127.0.0.1', port: 0 }, worker: { pollMs: 20 },
    } as const);
    try {
      const call = async (url: string, body?: unknown) => ({ ...parseJsonObject(await (await fetch(host.address + url, {
        headers: { authorization: 'Bearer local', 'content-type': 'application/json', 'idempotency-key': 'ctx' },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) })).json()) });
      const conversation = String((await call('/api/v1/conversations', { title: 'ctx' }))['conversationId']);
      const run = String((await call(`/api/v1/conversations/${conversation}/runs`, { input: { content: [{ type: 'text', text: 'hi' }] } }))['runId']);
      for (let i = 0; i < 80 && (await call(`/api/v1/runs/${run}`))['status'] !== 'completed'; i += 1) await delay(25);
      const snapshot = await call(`/api/v1/runs/${run}`);
      assert.equal(snapshot['status'], 'completed');
      const report = parseJsonObject(snapshot['context']);
      assert.equal(Object.hasOwn(report, 'toolRecall'), false);
      const row = (await pool.query('SELECT state FROM viper_engine.runtime_checkpoints WHERE run_id = ?', [run])).rows[0] as { state: string };
      const checkpoint = JSON.parse(row.state);
      const budget = checkpoint['contextBudget'] as Record<string, number>;
      assert.equal(budget['windowTokens'], 50000, 'the model window replaces the configured 200k');
      assert.equal(budget['recentTurns'], 4, 'what the model leaves out comes from the configured budget');
      assert.deepEqual(checkpoint.contextCheckpoint.report.toolRecall, { reason: 'no_matching_records', targetTokens: 30000 });
      assert.deepEqual(asked, ['qwen/small-window']);
    } finally { await host.close(); }
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});
