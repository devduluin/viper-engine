import assert from 'node:assert/strict';
import { test } from 'node:test';
import { undiciFailureCode } from '../../../src/adapters/mcp/errors/classify.js';
import { afterDispatch } from '../../../src/adapters/mcp/client/failures.js';
import { clampRequestTimeout, MCP_REQUEST_CEILING_MS, TRANSPORT_HARD_LIMIT_MS } from '../../../src/adapters/mcp/client/limits.js';

/** The exact shape undici produces: the machine code lives on `cause`, never on the wrapper. */
function wrapped(code: string): Error {
  const inner = new Error('inner');
  (inner as Error & { code?: string }).code = code;
  inner.name = 'HeadersTimeoutError';
  const outer = new TypeError('fetch failed');
  (outer as Error & { cause?: unknown }).cause = inner;
  return outer;
}

test('undici transport failures are classified from the cause chain, not the wrapper text', () => {
  // A wrapper alone carries no machine code; only the cause does.
  assert.equal(undiciFailureCode(new TypeError('fetch failed')), undefined);
  assert.equal(undiciFailureCode(wrapped('UND_ERR_HEADERS_TIMEOUT')), 'timeout');
  assert.equal(undiciFailureCode(wrapped('UND_ERR_BODY_TIMEOUT')), 'timeout');
  assert.equal(undiciFailureCode(wrapped('UND_ERR_CONNECT_TIMEOUT')), 'timeout');
  assert.equal(undiciFailureCode(wrapped('UND_ERR_SOCKET')), 'connection_unavailable');
  assert.equal(undiciFailureCode(wrapped('UND_ERR_CLOSED')), 'connection_unavailable');
  // An unknown machine code must never be guessed from wording.
  assert.equal(undiciFailureCode(wrapped('UND_ERR_SOMETHING_NEW')), undefined);
});

test('a transport timeout after dispatch stays unknown but is classified as timeout', () => {
  const outcome = afterDispatch(wrapped('UND_ERR_HEADERS_TIMEOUT'), undefined);
  assert.equal(outcome.status, 'unknown');
  assert.ok(outcome.status === 'unknown' && outcome.error.code === 'timeout');
});

test('a socket failure after dispatch is unknown and connection_unavailable', () => {
  const outcome = afterDispatch(wrapped('UND_ERR_SOCKET'), undefined);
  assert.equal(outcome.status, 'unknown');
  assert.ok(outcome.status === 'unknown' && outcome.error.code === 'connection_unavailable');
});

test('the engine request timeout can never exceed the transport hard limit', () => {
  // undici cuts a request at 300s regardless of what the host configured.
  assert.equal(TRANSPORT_HARD_LIMIT_MS, 300_000);
  assert.ok(MCP_REQUEST_CEILING_MS < TRANSPORT_HARD_LIMIT_MS);
  // The host used to send 660000, which undici silently cut at 301s.
  assert.equal(clampRequestTimeout(660_000), MCP_REQUEST_CEILING_MS);
  assert.equal(clampRequestTimeout(300_000), MCP_REQUEST_CEILING_MS);
  assert.equal(clampRequestTimeout(5_000), 5_000);
  assert.equal(clampRequestTimeout(1_000_000), MCP_REQUEST_CEILING_MS);
});
