import assert from 'node:assert/strict';
import test from 'node:test';
import { createUserMemory } from '../../../src/bootstrap/user-memory.js';
import { createDatabase } from './database.js';
import { owner, other, tenanted } from './fixtures.js';
import { http, request, field, errorCode } from './http-fixtures.js';
import { testScope } from '../../support/agent/setup.js';

test('user memory authoring is atomic, duplicate-safe, scoped and absent from chat history', async () => {
  const db = await createDatabase(); const memory = createUserMemory(db.pool);
  try {
    const first = await memory.save(owner, { requestId: 'save-1', text: '  Saya suka laporan singkat  ' });
    assert.equal(first.text, 'Saya suka laporan singkat'); assert.equal(first.revision, 1);
    const replay = await memory.save(owner, { requestId: 'save-1', text: 'Saya suka laporan singkat' });
    assert.equal(replay.noteId, first.noteId);
    const duplicates = await Promise.all([memory.save(owner, { requestId: 'save-2', text: first.text! }),
      memory.save(owner, { requestId: 'save-3', text: first.text! })]);
    assert.ok(duplicates.every(note => note.noteId === first.noteId));
    const visible = await db.pool.query('SELECT id FROM viper_engine.conversations WHERE deleted_at IS NULL');
    assert.equal(visible.rowCount, 0);
    assert.equal((await db.pool.query('SELECT id FROM viper_engine.messages')).rowCount, 1);
    for (const scope of [other, tenanted, testScope('actor-a', 'other-app')]) {
      assert.equal((await memory.list(scope)).items.length, 0);
      await assert.rejects(memory.delete(scope, first.noteId, { requestId: 'cross', expectedRevision: 1 }), { code: 'NOT_FOUND' });
    }
    assert.equal((await memory.search(owner, 'laporan')).items[0]?.noteId, first.noteId);
    await assert.rejects(memory.save(owner, { requestId: 'save-1', text: 'Changed' }), { code: 'IDEMPOTENCY_CONFLICT' });
    assert.equal((await memory.list(owner)).items.length, 1);
  } finally { await db.drop(); }
});

test('correction and deletion enforce revisions, rollback invalid writes and stop future retrieval', async () => {
  const db = await createDatabase(); const memory = createUserMemory(db.pool);
  try {
    const first = await memory.save(owner, { requestId: 's1', text: 'Laporan singkat' });
    const corrected = await memory.save(owner, { requestId: 'c1', noteId: first.noteId, expectedRevision: 1, text: 'Laporan rinci' });
    assert.equal(corrected.revision, 2); assert.equal(corrected.text, 'Laporan rinci');
    assert.equal((await memory.save(owner, { requestId: 'c1', noteId: first.noteId, expectedRevision: 1, text: 'Laporan rinci' })).revision, 2);
    const before = (await db.pool.query('SELECT id FROM viper_engine.messages')).rowCount;
    await assert.rejects(memory.save(owner, { requestId: 'stale', noteId: first.noteId, expectedRevision: 1, text: 'Stale' }), { code: 'REVISION_CONFLICT' });
    assert.equal((await db.pool.query('SELECT id FROM viper_engine.messages')).rowCount, before);
    await memory.delete(owner, first.noteId, { requestId: 'd1', expectedRevision: 2 });
    assert.equal((await memory.delete(owner, first.noteId, { requestId: 'd1', expectedRevision: 2 })).status, 'deleted');
    assert.equal((await memory.search(owner, 'laporan')).items.length, 0);
    assert.equal((await memory.list(owner)).items.length, 0);
    const replay = await memory.save(owner, { requestId: 's1', text: 'Laporan singkat' });
    assert.equal(replay.status, 'deleted', 'retry must not resurrect a deleted note');
    for (const text of [' ', '😀'.repeat(2049)]) await assert.rejects(async () => memory.save(owner, { requestId: 'invalid', text }), { code: 'INVALID_REQUEST' });
  } finally { await db.drop(); }
});

test('memory HTTP works through real authentication/schema boundary and can be disabled', async () => {
  const db = await createDatabase(); const app = http(db.pool, { userMemory: true });
  try {
    const created = await request(app, 'POST', '/api/v1/memory', { requestId: 'web-1', text: 'Saya suka ringkasan' }, { status: 200, schema: 'MemoryNote' });
    const id = field(created, 'noteId');
    await request(app, 'GET', '/api/v1/memory?query=ringkasan', undefined, { status: 200, schema: 'MemoryPage' });
    const denied = await request(app, 'POST', `/api/v1/memory/${id}/correct`, { requestId: 'cross', text: 'bad', expectedRevision: 1 }, { token: 'other', status: 404 });
    assert.equal(errorCode(denied), 'NOT_FOUND');
    await request(app, 'POST', '/api/v1/memory', { requestId: 'injected', text: 'x', actorId: 'other' }, { status: 400 });
    await request(app, 'GET', '/api/v1/memory?query=x', undefined, { status: 400 });
    for (const query of ['%20%20', encodeURIComponent('😀'.repeat(100)), 'ab&query=cd']) {
      await request(app, 'GET', `/api/v1/memory?query=${query}`, undefined, { status: 400 });
    }
    await request(app, 'POST', `/api/v1/memory/${id}/correct`, { requestId: 'web-2', text: 'Laporan rinci', expectedRevision: 1 }, { status: 200, schema: 'MemoryNote' });
    await request(app, 'POST', `/api/v1/memory/${id}/delete`, { requestId: 'web-3', expectedRevision: 2 }, { status: 200, schema: 'MemoryNote' });
    const unauth = await app.inject({ method: 'GET', url: '/api/v1/memory' }); assert.equal(unauth.statusCode, 401);
    assert.equal(unauth.headers['cache-control'], 'no-store');
    const disabled = http(db.pool); try { await request(disabled, 'GET', '/api/v1/memory', undefined, { status: 404 }); } finally { await disabled.close(); }
  } finally { await app.close(); await db.drop(); }
});

test('older relevant preferences remain searchable after more than fifty newer notes', async () => {
  const db = await createDatabase(); const memory = createUserMemory(db.pool);
  try {
    const first = await memory.save(owner, { requestId: 'old', text: 'Laporan berbentuk tabel' });
    await Promise.all(Array.from({ length: 51 }, (_, i) => memory.save(owner, { requestId: `new-${i}`, text: `Preferensi lainnya ${i}` })));
    const recent = await memory.list(owner); assert.equal(recent.hasMore, true);
    assert.ok(!recent.items.some(note => note.noteId === first.noteId));
    assert.equal((await memory.search(owner, 'laporan tabel')).items[0]?.noteId, first.noteId);
  } finally { await db.drop(); }
});
