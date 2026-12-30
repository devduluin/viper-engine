// BUKTI EMPIRIS arm D: apakah `withDeadline` (pembungkus operasi engine) ikut di-reset oleh progress?
//
// Kode di src/shared/async/deadline.ts hanya memanggil setTimeout SEKALI dan tidak pernah
// me-refresh-nya. Progress notification hanya sampai ke SDK client dan ke handler `onprogress`;
// NOTHING di jalur engine menyentuh timer itu. Jadi dugaan: tool yang hidup lebih lama dari
// requestTimeoutMs akan tetap mati sebagai `timeout`, walaupun transportnya sehat karena heartbeat.
//
// Dijalankan nyata lewat engine: connectMcp -> gateway.callTool -> timedMcp -> withDeadline.
import { connectMcp } from '../src/adapters/mcp/client/connect.js';
import { TestClock } from '../tests/support/agent/identity.js';
import { testConnection, testScope } from '../tests/support/agent/setup.js';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS ?? 8_000);
const TOOL_MS = Number(process.env.TOOL_MS ?? 20_000);
const BEAT_MS = Number(process.env.BEAT_MS ?? 1_000);

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function createBeatingServer(beat: () => void): Server {
  const server = new Server({ name: 'beat-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: 'slow', description: 'Slow but alive', inputSchema: { type: 'object' as const, properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const token = request.params._meta?.progressToken;
    let ticking = token !== undefined;
    let sent = 0;
    if (ticking) {
      const tick = async (): Promise<void> => {
        while (ticking) {
          await sleep(BEAT_MS);
          if (!ticking) return;
          sent += 1;
          beat();
          try {
            await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: sent } });
          } catch { return; }
        }
      };
      void tick();
    }
    await sleep(TOOL_MS);
    ticking = false;
    return { content: [{ type: 'text', text: JSON.stringify({ beats: sent }) }] } as CallToolResult;
  });
  return server;
}

async function startServer(): Promise<{ url: string; beats: () => number; stop: () => Promise<void> }> {
  let beats = 0;
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const http = createServer(async (request, response) => {
    const id = request.headers['mcp-session-id'];
    let transport = typeof id === 'string' ? sessions.get(id) : undefined;
    if (transport === undefined) {
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: sessionId => { sessions.set(sessionId, created); },
      });
      await createBeatingServer(() => { beats += 1; }).connect(created);
      transport = created;
    }
    await transport.handleRequest(request, response);
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    beats: () => beats,
    async stop() {
      await Promise.all([...sessions.values()].map(t => t.close()));
      http.closeAllConnections();
      await new Promise<void>(resolve => http.close(() => resolve()));
    },
  };
}

const server = await startServer();
const owner = Object.freeze({ scope: testScope(), connection: testConnection() });
const connection = await connectMcp(owner, { kind: 'streamable_http', url: server.url }, {
  clock: new TestClock(Date.now()),
  connectTimeoutMs: 10_000,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
});

const tools = await connection.gateway.listTools(owner);
const slow = tools.ok ? tools.value.items.find(t => t.ref.name === 'slow') : undefined;
if (slow === undefined) {
  console.log('GAGAL: tool slow tidak ditemukan', JSON.stringify(tools).slice(0, 200));
  process.exit(1);
}

console.log(`requestTimeoutMs=${REQUEST_TIMEOUT_MS}ms  tool_butuh=${TOOL_MS}ms  beat=${BEAT_MS}ms`);
console.log('Memanggil lewat engine (timedMcp -> withDeadline) ...');
const started = Date.now();
const outcome = await connection.gateway.callTool({
  ...owner,
  runId: 'run-proof' as never,
  toolCallId: 'tool_call-proof' as never,
  tool: slow.ref,
  arguments: {},
});
const elapsedS = Math.round((Date.now() - started) / 1000);

console.log(`\nhasil: ${JSON.stringify(outcome).slice(0, 300)}`);
console.log(`durasi: ${elapsedS}s | progress dari server: ${server.beats()}`);

console.log('\n=== VERDICT ARM D ===');
const failed = outcome.status !== 'success';
if (failed && elapsedS * 1000 < TOOL_MS) {
  console.log(`TERBUKTI: engine memutus di ~${elapsedS}s walau server hidup dan mengirim ${server.beats()} progress.`);
  console.log('Artinya heartbeat tidak memperpanjang batas waktu engine; deadline absolut tetap berlaku.');
} else if (!failed) {
  console.log(`SELAMAT: operasi selesai di ${elapsedS}s (lewat requestTimeoutMs) -> deadline IKUT di-reset.`);
} else {
  console.log(`MATI di ${elapsedS}s (${JSON.stringify(outcome).slice(0, 120)})`);
}

await connection.close();
await server.stop();
process.exit(0);
