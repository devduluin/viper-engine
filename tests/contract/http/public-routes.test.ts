import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHttpServer } from '../../../src/entrypoints/http/server.js';
import { parseId } from '../../../src/contracts/identity/ids.js';

// Hosts serve health, login and first-run setup before anyone has a token; engine routes must stay protected.
test('public host routes skip authentication by exact path; engine routes and other paths still require it', async () => {
  let calls = 0;
  const app = createHttpServer({ execute: async () => { calls += 1; return {}; } }, {
    requestBytes: 1024, publicRoutes: ['/api/pro/auth/login', '/api/v1/conversations'],
    authenticate: async token => token === 'valid' ? { actorId: parseId('actor', 'actor'), appId: parseId('app', 'app') } : undefined });
  app.post('/api/pro/auth/login', async () => ({ ok: true }));
  app.get('/api/pro/auth/me', async () => ({ ok: true }));
  try {
    assert.equal((await app.inject({ method: 'POST', url: '/api/pro/auth/login', payload: {} })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/pro/auth/login?next=/chat', payload: {} })).statusCode, 200, 'query is ignored for matching');
    assert.equal((await app.inject({ method: 'GET', url: '/api/pro/auth/me' })).statusCode, 401, 'not listed: still protected');
    assert.equal((await app.inject({ method: 'GET', url: '/api/pro/auth/login/extra' })).statusCode, 401, 'exact match only');
    const engine = await app.inject({ method: 'POST', url: '/api/v1/conversations', payload: {} });
    assert.equal(engine.statusCode, 401, 'an engine route listed as public still needs an authenticated scope');
    assert.equal(calls, 0);
  } finally { await app.close(); }
});
