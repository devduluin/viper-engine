import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineRecall } from '../../../src/application/recall/service.js';
import { recallStub, note } from '../../support/recall/store.js';
import { testScope } from '../../support/agent/setup.js';
import { TestClock, TestIds } from '../../support/agent/identity.js';

test('relevant notes preserve provenance, prefer matching preferences, and do not inject unrelated notes', async () => {
  const scope = testScope();
  const recall = new EngineRecall(recallStub({ notes: async (owner, query) => {
    assert.equal(owner, scope); assert.equal(query.limit, 50);
    return { schemaVersion: 1, hasMore: false, items: [note,
      { ...note, noteId: 'report', text: 'Format laporan kehadiran sebagai tabel', updatedAt: 2 }] };
  } }), new TestClock(), new TestIds());
  const selected = await recall.relevantNotes(scope, { query: 'laporan tabel' });
  assert.equal(selected.items[0]?.noteId, 'report');
  assert.equal(selected.items[0]?.trust, 'user_asserted');
  assert.deepEqual(selected.items[0]?.source, note.source);
  assert.deepEqual((await recall.relevantNotes(scope, { query: 'halo' })).items, []);
});

test('selection enforces actual UTF8 byte budget without truncating provenance or assertions', async () => {
  const recall = new EngineRecall(recallStub({ notes: async () => ({ schemaVersion: 1, hasMore: true,
    items: [{ ...note, text: `laporan ${'界'.repeat(1000)}` }, { ...note, noteId: 'small', text: 'laporan tabel' }] }) }),
  new TestClock(), new TestIds());
  const result = await recall.relevantNotes(testScope(), { query: 'laporan', maxBytes: 512 });
  assert.deepEqual(result.items.map(item => item.noteId), ['small']);
  assert.ok(new TextEncoder().encode(JSON.stringify(result.items)).byteLength <= 512);
  assert.equal(result.hasMore, true);
});

test('each retrieval re-reads current scoped notes so correction and deletion take effect', async () => {
  let active = true;
  const recall = new EngineRecall(recallStub({ notes: async () => ({ schemaVersion: 1, hasMore: false,
    items: active ? [{ ...note, text: 'laporan tabel' }] : [] }) }), new TestClock(), new TestIds());
  assert.equal((await recall.relevantNotes(testScope(), { query: 'laporan' })).items.length, 1);
  active = false;
  assert.equal((await recall.relevantNotes(testScope(), { query: 'laporan' })).items.length, 0);
});

test('invalid retrieval limits/query fail before touching storage', async () => {
  const recall = new EngineRecall(recallStub(), new TestClock(), new TestIds());
  for (const input of [{ query: '' }, { query: 'report', limit: 0 }, { query: 'report', maxBytes: 511 }]) {
    await assert.rejects(recall.relevantNotes(testScope(), input));
  }
});

test('retrieval searches older matching notes through bounded literal terms rather than latest notes only', async () => {
  const queries: string[] = [];
  const recall = new EngineRecall(recallStub({ notes: async (_scope, input) => {
    assert.equal(input.limit, 50); assert.ok(input.query); queries.push(input.query);
    return { schemaVersion: 1, hasMore: false, items: input.query === 'laporan' ? [{ ...note, text: 'laporan tabel' }] : [] };
  } }), new TestClock(), new TestIds());
  const result = await recall.relevantNotes(testScope(), { query: 'laporan tabel format bahasa pilihan saya tujuh' });
  assert.equal(result.items.length, 1); assert.equal(queries.length, 6);
  assert.equal(new Set(result.items.map(item => item.noteId)).size, 1);
});
