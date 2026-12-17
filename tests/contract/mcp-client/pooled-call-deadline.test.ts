import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { PooledMcpGateway } from '../../../src/adapters/mcp/client/pooled-gateway.js';
import type { McpConnectionPool } from '../../../src/adapters/mcp/client/connection-pool.js';
import type { McpCallOptions, McpToolCallRequest } from '../../../src/contracts/mcp/gateway.js';
import { owner, connection } from '../../support/mcp/pool-fixtures.js';

const clock = { now: () => Date.now() };
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const request = (): McpToolCallRequest => ({
  scope: owner, connection, runId: parseId('run', 'r'), toolCallId: parseId('tool_call', 'c'),
  tool: { connectionId: connection.id, serverId: connection.serverId, name: 'slow', definitionVersion: '1' },
  arguments: {},
});

/** A pool whose connection gateway is scripted; acquisition delay is configurable. */
function scriptedPool(callTool: (options: McpCallOptions) => Promise<unknown>, acquireMs = 0): McpConnectionPool {
  return {
    async acquire() {
      await sleep(acquireMs);
      return { ok: true, connection: { gateway: { callTool: (_request: unknown, options: McpCallOptions) => callTool(options) } } };
    },
  } as unknown as McpConnectionPool;
}

// Production regression (2026-12-17): the pooled layer wrapped the whole call in a total-duration timer of
// requestTimeoutMs + connectTimeoutMs, so a tool streaming heartbeats was still cut at 320 s. The inner
// gateway owns the call deadline (idle-based, capped by deadlineAt); the pool only bounds acquisition.
test('pooled gateway does not cap a dispatched call by total duration', async () => {
  const gateway = new PooledMcpGateway(scriptedPool(async () => {
    await sleep(300);
    return { status: 'success', content: [] };
  }), clock, 50, 50);
  const started = Date.now();
  const outcome = await gateway.callTool(request());
  assert.equal(outcome.status, 'success');
  assert.ok(Date.now() - started >= 290, 'call must be allowed to outlive requestTimeoutMs + connectTimeoutMs');
});

test('pooled gateway still bounds connection acquisition and reports it as not dispatched', async () => {
  let dispatched = false;
  const gateway = new PooledMcpGateway(scriptedPool(async () => { dispatched = true; return { status: 'success', content: [] }; }, 400),
    clock, 50, 50);
  const started = Date.now();
  const outcome = await gateway.callTool(request());
  assert.notEqual(outcome.status, 'success');
  assert.equal(dispatched, false);
  assert.ok(Date.now() - started < 350, `acquisition must be cut near 100 ms, took ${Date.now() - started} ms`);
});

test('caller deadlineAt and signal still reach the dispatched call', async () => {
  let seen: McpCallOptions | undefined;
  const gateway = new PooledMcpGateway(scriptedPool(async options => { seen = options; return { status: 'success', content: [] }; }),
    clock, 50, 50);
  const controller = new AbortController();
  const deadlineAt = Date.now() + 60_000;
  await gateway.callTool(request(), { signal: controller.signal, deadlineAt });
  assert.equal(seen?.deadlineAt, deadlineAt);
  assert.equal(seen?.signal, controller.signal);
});
