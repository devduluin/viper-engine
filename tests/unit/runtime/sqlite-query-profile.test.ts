import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { callerOf, captureStack, createQueryProfile, QueryProfile } from '../../../src/adapters/persistence/sqlite/query-profile.js';
import type { QueryProfileSummary } from '../../../src/adapters/persistence/sqlite/query-profile.js';

const spin = (ms: number): void => { const end = performance.now() + ms; while (performance.now() < end) { /* block */ } };

test('query profile is off unless VIPER_SQL_PROFILE is set', () => {
  assert.equal(createQueryProfile({}), undefined);
  assert.equal(createQueryProfile({ VIPER_SQL_PROFILE: '0' }), undefined);
});

test('query profile groups statements and reports stretches without a macrotask boundary', async () => {
  const summaries: QueryProfileSummary[] = [];
  const profile = new QueryProfile(summary => summaries.push(summary));
  for (let index = 0; index < 3; index += 1) {
    const startedAt = performance.now();
    spin(30);
    profile.record('SELECT *\n  FROM messages WHERE id = ?', startedAt, 2);
    await Promise.resolve();
  }
  const startedAt = performance.now();
  profile.record('UPDATE runs SET x = 1', startedAt, 1);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  profile.report();
  assert.equal(summaries.length, 1);
  const [summary] = summaries;
  assert.equal(summary!.statements, 4);
  assert.equal(summary!.top[0]!.sql, 'SELECT * FROM messages WHERE id = ?');
  assert.equal(summary!.top[0]!.count, 3);
  assert.equal(summary!.stretches.length, 1);
  assert.equal(summary!.stretches[0]!.statements, 4);
  assert.ok(summary!.stretches[0]!.wallMs >= 80);
  profile.report();
  assert.equal(summaries.length, 1, 'an empty window writes nothing');
});

async function viaStore(profile: QueryProfile): Promise<void> {
  await Promise.resolve();
  profile.record('SELECT 1', performance.now(), 1, captureStack());
}

test('callerOf names the closest frames outside the pool and node internals, async frames included', async () => {
  const summaries: QueryProfileSummary[] = [];
  const profile = new QueryProfile(summary => summaries.push(summary));
  await viaStore(profile);
  profile.report();
  const [caller] = summaries[0]!.top[0]!.callers;
  assert.match(caller!, /^1x viaStore@runtime\/sqlite-query-profile\.test\.ts:\d+/);
  assert.equal(callerOf('Error\n    at node:internal/foo (node:internal/foo:1:1)'), '(no frames)');
  assert.equal(callerOf('Error\n    at async Thing.load (file:///D:/x/src/a/checkpoint-reader.js:12:5)\n    at pool.js'), 'Thing.load@src/a/checkpoint-reader.js:12'.replace('src/a', 'a'));
});