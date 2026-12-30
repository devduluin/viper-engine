import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { connectMcp } from '../../../src/adapters/mcp/client/connect.js';
import { RUN_ID_META_KEY } from '../../../src/adapters/mcp/client/gateway.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { TestClock } from '../../support/agent/identity.js';
import { owner } from '../../support/mcp/harness.js';

/** Runs one tools/call and returns the `_meta` run id the server saw. */
async function seenRunId(forwardRunId?: boolean): Promise<unknown> {
  let seen: unknown;
  const server = new Server({ name: 'meta-fixture', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }));
  server.setRequestHandler(CallToolRequestSchema, request => {
    seen = request.params._meta?.[RUN_ID_META_KEY];
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const mcp = await connectMcp(owner, {
    kind: 'streamable_http', url: 'http://127.0.0.1:1/mcp', ...(forwardRunId === undefined ? {} : { forwardRunId }),
  }, { transport: clientSide, clock: new TestClock(Date.now()), connectTimeoutMs: 5_000, requestTimeoutMs: 5_000 });
  try {
    const [ping] = await mcp.catalog.all();
    assert.ok(ping);
    const outcome = await mcp.gateway.callTool({
      ...owner, runId: parseId('run', 'r1'), toolCallId: parseId('tool_call', 'c1'), tool: ping.ref, arguments: {},
    });
    assert.equal(outcome.status, 'success');
    return seen;
  } finally {
    await mcp.session.close();
  }
}

test('the run id reaches only a server whose endpoint opted in', async () => {
  assert.equal(await seenRunId(true), 'r1');
  assert.equal(await seenRunId(), undefined);
  assert.equal(await seenRunId(false), undefined);
});
