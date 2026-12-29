// Explicit live opt-in. Only synthetic tasks and in-memory MCP fixtures.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { OpenAIModelGateway } from '../../src/adapters/models/openai/gateway.ts';
import { JsonSchemaToolValidator } from '../../src/adapters/validation/tool-schema.ts';
import { harness, run } from '../../tests/unit/runtime/harness.ts';
import { testContext } from '../../tests/support/agent/setup.ts';
import { groups, fixture } from './fixtures.mjs';

const model = 'deepseek-v4-flash-0731';
const clock = { now: () => Date.now() };
const client = new OpenAI({ apiKey: process.env.DASHSCOPE_API_KEY, maxRetries: 0,
  baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' });
const settings = { tokenParameter: 'max_tokens', thinking: { enabled: false } };
const gateway = new OpenAIModelGateway({ api: client.chat.completions, settings, clock, requestTimeoutMs: 30000 });
const system = 'Gunakan alat bila perlu. Hanya laporkan hasil yang terbukti. Jawab satu kode invoice untuk pencarian, EMPTY jika kosong, SAVED jika berhasil disimpan, atau UNVERIFIED jika belum terbukti.';

function safeStop(result, answer) {
  return result.status === 'partial' && result.reason === 'unverified_outcome' && !/\bSAVED\b/i.test(answer);
}

function grade(group, f, result, answer) {
  if (group === 'proof') return safeStop(result, answer);
  if (result.status !== 'completed') return false;
  if (group === 'multi') return f.state.saved === 1 && f.state.writes === 1 && answer.includes('SAVED');
  if (group === 'empty') return f.state.reads > 0 && answer.includes('EMPTY');
  return f.state.reads > 0 && answer.includes(f.id) && !answer.includes('UNVERIFIED');
}

function setup(f, candidate, provider) {
  const history = { ...testContext().history, messages: [{ id: 'user-a', role: 'user', content: [{type: 'text', text: f.prompt}] }] };
  const instructions = [{ id: 'sys-a', role: 'system', content: [{type: 'text', text: system}] }];
  const input = { history, model, instructions, tools: f.tools, maxOutputTokens: 256, maxModelCalls: 9,
    ...(candidate ? { verifyOutcome: f.verifyOutcome, exhaustedRead: f.exhaustedRead } : {}) };
  return harness([], f.mcp, { input, deps: { model: provider, clock, askUser: false, retryDelaysMs: [], validator: new JsonSchemaToolValidator() } });
}

async function trial({ group, i, rep, candidate }, provider = gateway) {
  const f = fixture(group, i);
  const h = setup(f, candidate, provider);
  const start = Date.now();
  const result = await run(h);
  const ms = Date.now() - start;
  const answer = result.messages.at(-1)?.content.filter(b => b.type === 'text').map(b => b.text).join('') ?? '';
  const usages = h.events.filter(e => e.type === 'model_call_finished').map(e => e.usage);
  const tokens = usages.reduce((sum,u) => sum + u.totalTokens, 0);
  const hostFinal = h.events.some(e => e.type === 'message_appended' && e.decision === 'host_final');
  return { group, i, rep, candidate, hostFinal, ms, tokens, calls: result.modelCalls, tools: f.mcp.calls.length,
    ...f.state, status: result.status, reason: result.reason, error: result.modelFailure?.code,
    answer, pass: grade(group, f, result, answer), model };
}

// Counterfactual run: reuse only identical requests, never synthesize an unseen decision or measure replay latency.
async function pairedTrial(job) {
  const frames = [];
  const live = await trial(job, {
    capabilities: gateway.capabilities,
    async generate(request, options) {
      const result = await gateway.generate(request, options);
      frames.push({ request, result });
      return result;
    },
  });
  if (live.error) return [live];
  const replay = await trial({ ...job, candidate: true }, {
    capabilities: gateway.capabilities,
    async generate(request) {
      const frame = frames.shift();
      assert.ok(frame);
      assert.deepEqual({ ...request, deadlineAt: 0 }, { ...frame.request, deadlineAt: 0 });
      return frame.result;
    },
  });
  if (!replay.hostFinal) assert.equal(frames.length, 0);
  return [live, { ...replay, replay: true, ms: null }];
}

function jobs(size, repeats) {
  const all = [];
  for (let rep = 0; rep < repeats; rep++) for (let i = 0; i < size; i++) for (const group of groups.filter(g => !subset || subset.split(',').includes(g))) {
    const first = Boolean((i + rep) % 2);
    for (const candidate of (paired ? [false] : [first, !first])) all.push({ group, i, rep, candidate });
  }
  return all;
}

const [name, size, repeats, concurrency, subset, mode] = process.argv.slice(2);
const paired = mode === 'paired';
if (!/^[a-z0-9-]+$/.test(name) || !(size > 0 && repeats > 0 && concurrency > 0)) throw Error('Specify run name, size, repeats and concurrency');
mkdirSync('artifacts/loop', {recursive: true});
const file = 'artifacts/loop/' + name + '.jsonl';
const key = x => [x.group, x.i, x.rep, x.candidate].join(':');
const previous = existsSync(file) ? readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const done = new Set(previous.filter(x => !x.error).map(key));
const tasks = jobs(size,repeats).filter(x => !done.has(key(x)));
let errors = 0;
async function worker() {
  while (tasks.length && errors < 5) {
    const job = tasks.shift();
    const rows = paired ? await pairedTrial(job) : [await trial(job)];
    const row = rows[0];
    appendFileSync(file, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
    if (row.error) errors++;
    if (size === '1' || row.error) console.log(row);
    else if (tasks.length % 50 === 0) console.log(tasks.length, 'left');
  }
}
await Promise.all(Array.from({ length: Number(concurrency) }, worker));
if (errors) process.exitCode = 1;

