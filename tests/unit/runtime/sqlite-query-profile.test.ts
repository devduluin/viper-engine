import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { createQueryProfile, QueryProfile } from '../../../src/adapters/persistence/sqlite/query-profile.js';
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
