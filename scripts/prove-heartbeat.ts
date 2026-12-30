// BUKTI EMPIRIS (bukan produksi): apakah progress heartbeat menyelamatkan tool yang diam?
//
// Empat arm terpisah, masing-masing menjawab satu pertanyaan yang berbeda:
//   A  SDK tanpa heartbeat        -> apakah tool diam benar-benar dipotong?
//   B  SDK dengan heartbeat       -> apakah heartbeat mereset timeout SDK?
//   C  SDK heartbeat > 300 detik  -> apakah bodyTimeout undici (per-chunk) juga ditembus?
//   D  deadline engine (timedMcp) -> apakah timer absolut engine ikut di-reset? (dugaan: TIDAK)
//
// Server yang dipakai adalah MCP server sungguhan (SDK) lewat HTTP, bukan tiruan.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const HEADER_BUDGET_MS = Number(process.env.HEADER_BUDGET_MS ?? 40_000);
const BEAT_MS = Number(process.env.BEAT_MS ?? 10_000);

type Args = Record<string, unknown>;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface SlowServer {
  readonly url: string;
  readonly beatsSent: () => number;
  stop(): Promise<void>;
}

/** Satu MCP server per sesi: satu instance Server tidak boleh dipakai dua transport. */
function createSlowServer(beat: () => void): Server {
  const server = new Server({ name: 'slow-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: 'slow', description: 'Answers after a delay', inputSchema: { type: 'object' as const, properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const args = (request.params.arguments ?? {}) as Args;
    const delayMs = Number(args['ms'] ?? 0);
    const beatMs = Number(args['beat'] ?? 0);
    const token = request.params._meta?.progressToken;
    let sent = 0;
    let ticking = beatMs > 0 && token !== undefined;
    if (ticking) {
      const tick = async (): Promise<void> => {
        while (ticking) {
          await sleep(beatMs);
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
    await sleep(delayMs);
    ticking = false;
    return { content: [{ type: 'text', text: JSON.stringify({ waited: delayMs, beats: sent }) }] } as CallToolResult;
  });
  return server;
}

/** MCP server yang menjawab `slow` setelah `ms` detik, sambil mengirim progress tiap `beatMs`. */
async function startSlowServer(): Promise<SlowServer> {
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
      await createSlowServer(() => { beats += 1; }).connect(created);
      transport = created;
    }
    await transport.handleRequest(request, response);
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    beatsSent: () => beats,
    async stop() {
      await Promise.all([...sessions.values()].map(t => t.close()));
      http.closeAllConnections();
      await new Promise<void>(resolve => http.close(() => resolve()));
    },
  };
}

interface ArmResult { name: string; ok: boolean; elapsedS: number; detail: string }

async function callSlow(url: string, args: Args, options: Record<string, unknown>): Promise<ArmResult> {
  const client = new Client({ name: 'prover', version: '1.0.0' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  const started = Date.now();
  try {
    const result = await client.callTool({ name: 'slow', arguments: args }, undefined, options);
    const text = (result as CallToolResult).content?.[0];
    return { name: '', ok: true, elapsedS: Math.round((Date.now() - started) / 1000), detail: JSON.stringify(text).slice(0, 80) };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { name: '', ok: false, elapsedS: Math.round((Date.now() - started) / 1000), detail: `${String(code ?? (error as Error).name)}: ${String((error as Error).message).slice(0, 90)}` };
  } finally {
    await client.close().catch(() => undefined);
  }
}

const async_arms: Array<[string, Args, Record<string, unknown>]> = [
  // A: tanpa onprogress -> SDK tidak menyisipkan progressToken, server diam, timeout SDK 40s berlaku.
  ['A sdk-tanpa-heartbeat', { ms: 90_000 }, { timeout: HEADER_BUDGET_MS }],
  // B: heartbeat 10s, server balas di 90s. Timer SDK 40s harus terus di-reset -> SUKSES.
  ['B sdk-heartbeat', { ms: 90_000, beat: BEAT_MS }, { timeout: HEADER_BUDGET_MS, onprogress: () => undefined, resetTimeoutOnProgress: true }],
];

// C dijalankan sendiri karena melewati batas 300s undici.
const armC: [string, Args, Record<string, unknown>] = [
  'C sdk-heartbeat-lewat-300s',
  { ms: Number(process.env.LONG_MS ?? 330_000), beat: BEAT_MS },
  { timeout: HEADER_BUDGET_MS, onprogress: () => undefined, resetTimeoutOnProgress: true },
];

const only = process.env.ARM ?? 'all';

async function main(): Promise<void> {
  const server = await startSlowServer();
  const results: ArmResult[] = [];
  try {
    if (only === 'C') {
      const r = await callSlow(server.url, armC[1], armC[2]);
      results.push({ ...r, name: armC[0] });
      console.log(`[${armC[0]}] ${r.elapsedS}s -> ${r.ok ? 'SELAMAT' : 'MATI'} (${r.detail})`);
    } else if (only === 'A') {
      const r = await callSlow(server.url, async_arms[0]![1], async_arms[0]![2]);
      results.push({ ...r, name: async_arms[0]![0] });
      console.log(`[${async_arms[0]![0]}] ${r.elapsedS}s -> ${r.ok ? 'SELAMAT' : 'MATI'} (${r.detail})`);
    } else if (only === 'B') {
      const r = await callSlow(server.url, async_arms[1]![1], async_arms[1]![2]);
      results.push({ ...r, name: async_arms[1]![0] });
      console.log(`[${async_arms[1]![0]}] ${r.elapsedS}s -> ${r.ok ? 'SELAMAT' : 'MATI'} (${r.detail})`);
    } else {
      const settled = await Promise.all(async_arms.map(async ([name, args, opts]) => {
        const r = await callSlow(server.url, args, opts);
        console.log(`[${name}] ${r.elapsedS}s -> ${r.ok ? 'SELAMAT' : 'MATI'} (${r.detail})`);
        return { ...r, name };
      }));
      results.push(...settled);
    }
    console.log(`progress notification terkirim server: ${server.beatsSent()}`);
  } finally {
    await server.stop();
  }
  console.log('\n=== VERDICT ===');
  for (const r of results) console.log(`${r.name}: ${r.ok ? 'SELAMAT' : 'MATI'} di ${r.elapsedS}s (${r.detail})`);
  process.exit(0);
}

await main();
