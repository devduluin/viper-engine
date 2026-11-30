import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { SqlitePool } from '../../../src/adapters/persistence/sqlite/pool.js';
import { migrateSqlitePrototype } from '../../../src/adapters/persistence/sqlite/migrate.js';
import { sqliteApiDatabase } from '../../../src/bootstrap/api-database-sqlite.js';
import { createAgentPort, applyAgentProfile } from '../../../src/application/durable/agents.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { testScope } from '../../support/agent/setup.js';
import type { RuntimeTool } from '../../../src/agent/execution/tool-catalog.js';

let n = 0;
const ids = { next: <K extends string>(kind: K) => parseId(kind, `${kind}-${++n}`) };
const profiles = [{ name: 'explorer', description: 'reads', instructions: 'Read only.', tools: ['os_file_read'] }];

test('AgentPort guards: profile, key, limits, idempotent key, foreign wait, cancel; profiles only narrow tools', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-agent-port-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await migrateSqlitePrototype(pool);
    const database = sqliteApiDatabase(pool, () => 1_800_000_000_000);
    const scope = testScope();
    const conversationId = parseId('conversation', 'conv-p');
    const runId = parseId('run', 'run-p');
    await database.transaction(async stores => {
      await stores.conversations.create(scope, { id: conversationId, at: 1 });
      await stores.runs.create(scope, { id: runId, conversationId, at: 1, events: [] });
    });
    const run = (await database.snapshot(stores => stores.agents.lineage(scope, runId)))!;
    const port = createAgentPort({ options: { database, profiles, maxLive: 2, maxPerTree: 3 }, scope, run, ids, now: () => 1 });
    const task = 'Read the README and summarize it.';
    await assert.rejects(port.spawn({ task, profile: 'hacker', key: 'x' }), { code: 'AGENT_UNKNOWN_PROFILE' });
    await assert.rejects(port.spawn({ task, profile: 'explorer', key: 'bad key!' }), /key/);
    const a = await port.spawn({ task, profile: 'explorer', key: 'a' });
    assert.equal((await port.spawn({ task, profile: 'explorer', key: 'a' })).id, a.id, 'same key = same sub-agent');
    await port.spawn({ task, profile: 'explorer', key: 'b' });
    await assert.rejects(port.spawn({ task, profile: 'explorer', key: 'c' }), { code: 'AGENT_LIMIT_REACHED' });
    await assert.rejects(port.wait([runId]), { code: 'AGENT_NOT_FOUND' });
    assert.deepEqual((await port.cancel([a.id])).map(view => view.id), [a.id]);
    const cancelRequested = (await pool.query(`SELECT cancel_requested_at_ms FROM viper_engine.runs WHERE id = ?`, [a.id])).rows[0];
    assert.notEqual((cancelRequested as Record<string, unknown>)['cancel_requested_at_ms'], null);
    // A child may not spawn: its own port refuses by depth.
    const child = (await database.snapshot(stores => stores.agents.lineage(scope, parseId('run', a.id))))!;
    const childPort = createAgentPort({ options: { database, profiles }, scope, run: child, ids, now: () => 1 });
    await assert.rejects(childPort.spawn({ task, profile: 'explorer', key: 'deep' }), { code: 'AGENT_DEPTH_LIMIT' });

    const tool = (name: string) => ({ alias: name, definition: { ref: { name } } }) as unknown as RuntimeTool;
    const plan = { tools: [tool('os_file_read'), tool('os_shell_run')] };
    assert.deepEqual(applyAgentProfile(plan, profiles[0], ids).tools.map(item => item.alias), ['os_file_read']);
    assert.deepEqual(applyAgentProfile(plan, undefined, ids).tools, [], 'unknown profile gets no tools');
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});

test('AgentPort serializes writers: one live writer per tree, readers stay parallel', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-agent-writer-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await migrateSqlitePrototype(pool);
    const database = sqliteApiDatabase(pool, () => 1_800_000_000_000);
    const scope = testScope();
    const conversationId = parseId('conversation', 'conv-w');
    const runId = parseId('run', 'run-w');
    await database.transaction(async stores => {
      await stores.conversations.create(scope, { id: conversationId, at: 1 });
      await stores.runs.create(scope, { id: runId, conversationId, at: 1, events: [] });
    });
    const run = (await database.snapshot(stores => stores.agents.lineage(scope, runId)))!;
    const team = [...profiles, { name: 'implementer', description: 'edits', instructions: 'Edit.', writes: true }];
    const port = createAgentPort({ options: { database, profiles: team, maxLive: 5 }, scope, run, ids, now: () => 1 });
    const task = 'Change the README title and report the diff.';
    const first = await port.spawn({ task, profile: 'implementer', key: 'w1' });
    await assert.rejects(port.spawn({ task, profile: 'implementer', key: 'w2' }), { code: 'AGENT_LIMIT_REACHED' });
    await port.spawn({ task, profile: 'explorer', key: 'r1' });
    await pool.query(`UPDATE viper_engine.runs SET status = 'completed' WHERE id = ?`, [first.id]);
    assert.equal((await port.spawn({ task, profile: 'implementer', key: 'w2' })).profile, 'implementer', 'next writer after the first settled');
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});

test('profiles given as a function are read per delivery: an added profile works without a restart', async () => {
  const { subAgentWiring } = await import('../../../src/application/durable/agents.js');
  const dir = await mkdtemp(path.join(process.cwd(), 'sqlite-agent-live-'));
  const pool = new SqlitePool({ engine: path.join(dir, 'engine.db') });
  try {
    await migrateSqlitePrototype(pool);
    const database = sqliteApiDatabase(pool, () => 1_800_000_000_000);
    const scope = testScope();
    const conversationId = parseId('conversation', 'conv-l');
    const runId = parseId('run', 'run-l');
    await database.transaction(async stores => {
      await stores.conversations.create(scope, { id: conversationId, at: 1 });
      await stores.runs.create(scope, { id: runId, conversationId, at: 1, events: [] });
    });
    const live = [...profiles];
    const options = { database, profiles: () => live };
    const context = { scope, runId, ids, now: () => 1, cancelled: false };
    const before = await subAgentWiring(options, context, { tools: [] });
    assert.deepEqual(before.agents?.profiles.map(p => p.name), ['explorer']);
    live.push({ name: 'translator', description: 'translates', instructions: 'Translate.', tools: [] });
    const after = await subAgentWiring(options, context, { tools: [] });
    assert.deepEqual(after.agents?.profiles.map(p => p.name), ['explorer', 'translator']);
    await after.agents!.spawn({ task: 'Translate the README into English.', profile: 'translator', key: 't1' });
  } finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
});
