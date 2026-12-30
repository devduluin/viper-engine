// E2E through the PRODUCTION path: PooledMcpGateway -> McpConnectionPool -> connectMcp -> real core
// os-mcp-server (dist) -> os_shell_exec silent SLEEP_S. Timeouts mirror production: request 300 s
// (clamped to 240 s by the engine), connect 20 s, so the old pooled cap was 320 s.
import { McpConnectionPool } from '../src/adapters/mcp/client/connection-pool.js';
import { PooledMcpGateway } from '../src/adapters/mcp/client/pooled-gateway.js';
import { parseId } from '../src/contracts/identity/ids.js';
import { TestClock } from '../tests/support/agent/identity.js';
import { owner, connection, MemoryDirectory, ScriptedCredentials, record, bearer } from '../tests/support/mcp/pool-fixtures.js';

const SLEEP_S = Number(process.env.SLEEP_S ?? 330);
const REQUEST_TIMEOUT_MS = 300_000;
const CONNECT_TIMEOUT_MS = 20_000;
const t0 = Date.now();
const ts = () => ((Date.now() - t0) / 1000).toFixed(1);

const core = await import('/etc/viper/src/apps/core/dist/server/os-mcp-server.js') as {
  startOsMcpHttpServer: (port: number, host: string, o: object) => Promise<{ url: string; accessToken: string; close(): Promise<void> }>;
};
const server = await core.startOsMcpHttpServer(0, '127.0.0.1', { workspaceRoot: '/etc/viper/data', requireDocker: false });
const clock = new TestClock(Date.now());
const connections = new McpConnectionPool({
  directory: new MemoryDirectory(record()), credentials: new ScriptedCredentials(bearer(server.accessToken)),
  resolveEndpoint: () => ({ kind: 'streamable_http', url: server.url }),
  clock, connectTimeoutMs: CONNECT_TIMEOUT_MS, requestTimeoutMs: REQUEST_TIMEOUT_MS,
});
const gateway = new PooledMcpGateway(connections, { now: () => Date.now() }, REQUEST_TIMEOUT_MS, CONNECT_TIMEOUT_MS);
const context = { scope: owner, connection };
const tools = await gateway.listTools(context);
const shell = tools.ok ? tools.value.items.find(t => t.ref.name === 'os_shell_exec') : undefined;
if (shell === undefined) { console.log('no os_shell_exec', JSON.stringify(tools).slice(0, 300)); process.exit(1); }
console.log(`start: sleep ${SLEEP_S}s via PooledMcpGateway(request=${REQUEST_TIMEOUT_MS}, connect=${CONNECT_TIMEOUT_MS})`);
const beat = setInterval(() => console.log(`PROGRESS ${ts()}s`), 60_000); beat.unref();
const outcome = await gateway.callTool({
  ...context, runId: parseId('run', 'e2e'), toolCallId: parseId('tool_call', 'e2e'), tool: shell.ref,
  arguments: { command: `sleep ${SLEEP_S} && echo DONE330`, timeoutMs: (SLEEP_S + 90) * 1000 },
}, { deadlineAt: Date.now() + 3_600_000 });
console.log(`RESULT elapsed=${ts()}s status=${outcome.status} done=${JSON.stringify(outcome).includes('DONE330')} ${JSON.stringify(outcome).slice(0, 160)}`);
await connections.closeAll().catch(() => {}); await server.close().catch(() => {});
process.exit(0);
