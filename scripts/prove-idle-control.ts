// ARM E: kontrol negatif. Tool yang BENAR-BENAR bisu harus tetap dipotong.
//
// Tanpa arm ini, perbaikan "idle timeout" bisa saja berubah menjadi "tidak pernah timeout",
// yang jauh lebih berbahaya: satu tool macet akan menggantung run selamanya.
//
// Dua kondisi diuji lewat engine sungguhan:
//   E1  server tidak mengirim progress sama sekali  -> harus MATI di ~requestTimeoutMs
//   E2  progress berhenti di tengah jalan          -> harus MATI setelah progress terakhir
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

const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS ?? 6_000);
const TOOL_MS = Number(process.env.TOOL_MS ?? 60_000);
const BEAT_MS = Number(process.env.BEAT_MS ?? 1_000);
const STOP_AFTER_BEATS = Number(process.env.STOP_AFTER_BEATS ?? 3);

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function createServerFor(mode: 'silent' | 'goes-quiet', beat: () => void): Server {
  const server = new Server({ name: 'quiet-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: 'slow', description: 'Slow', inputSchema: { type: 'object' as const, properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const token = request.params._meta?.progressToken;
    let ticking = mode === 'goes-quiet' && token !== undefined;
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
          if (sent >= STOP_AFTER_BEATS) { ticking = false; return; }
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

async function start(mode: 'silent' | 'goes-quiet'): Promise<{ url: string; beats: () => number; stop: () => Promise<void> }> {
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
      await createServerFor(mode, () => { beats += 1; }).connect(created);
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

const owner = Object.freeze({ scope: testScope(), connection: testConnection() });

async function runArm(name: string, mode: 'silent' | 'goes-quiet'): Promise<{ name: string; cut: boolean; elapsedS: number; detail: string }> {
  const server = await start(mode);
  const connection = await connectMcp(owner, { kind: 'streamable_http', url: server.url }, {
    clock: new TestClock(Date.now()), connectTimeoutMs: 10_000, requestTimeoutMs: REQUEST_TIMEOUT_MS,
  });
  try {
    const tools = await connection.gateway.listTools(owner);
    const slow = tools.ok ? tools.value.items.find(t => t.ref.name === 'slow') : undefined;
    if (slow === undefined) return { name, cut: false, elapsedS: 0, detail: 'tool tidak ditemukan' };
    const started = Date.now();
    const outcome = await connection.gateway.callTool({
      ...owner, runId: 'run-proof' as never, toolCallId: 'tool_call-proof' as never,
      tool: slow.ref, arguments: {},
    });
    const elapsedS = Math.round((Date.now() - started) / 1000);
    const cut = outcome.status !== 'success';
    const detail = outcome.status === 'success' ? 'SELAMAT' : JSON.stringify(outcome.error).slice(0, 100);
    console.log(`[${name}] ${elapsedS}s -> ${cut ? 'DIPOTONG' : 'SELAMAT'} | progress server: ${server.beats()} (${detail})`);
    return { name, cut, elapsedS, detail };
  } finally {
    await connection.close();
    await server.stop();
  }
}

const results = [
  await runArm('E1 server bisu total', 'silent'),
  await runArm('E2 progress berhenti di tengah', 'goes-quiet'),
];

console.log('\n=== VERDICT ARM E (kontrol negatif) ===');
console.log(`requestTimeoutMs=${REQUEST_TIMEOUT_MS}ms, tool menahan ${TOOL_MS}ms`);
for (const r of results) {
  console.log(`${r.name}: ${r.cut ? 'DIPOTONG' : 'TIDAK DIPOTONG'} di ${r.elapsedS}s (${r.detail})`);
}
const bothOk = results.every(r => r.cut && r.elapsedS * 1000 <= REQUEST_TIMEOUT_MS * 2);
console.log(bothOk
  ? 'TERBUKTI: keheningan tetap dipotong. Idle timeout tidak menjadi "tanpa timeout".'
  : 'GAGAL: ada tool bisu yang tidak dipotong -> perbaikan terlalu longgar.');
process.exit(bothOk ? 0 : 1);
