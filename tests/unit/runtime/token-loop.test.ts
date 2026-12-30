import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, run, runtimeTool, StubMcp, success, finalText, callsOf } from './harness.js';
import { initialState, encodeState, decodeState } from '../../../src/application/durable/state.js';
import { TaskTokenAdmissionDenied } from '../../../src/agent/policies/token-budget.js';
import type { RuntimeEvent } from '../../../src/agent/runtime/types.js';

test('unaffordable prompt stops before any model/tool request and appends a bounded stop notice', async () => {
  const h = harness([], new StubMcp(() => success({})), { input: { limits: { maxTotalTokens: 1 } } });
  const result = await run(h);
  assert.equal(result.reason, 'token_limit'); assert.equal(h.model.requests.length, 0);
  assert.match(JSON.stringify(result.messages), /batas token/i);
  assert.equal(h.events.some(event => event.type === 'model_call_started'), false);
});
test('provider reconciliation blocks the next step, preserves successful tool results and marks partial', async () => {
  const frame = { ...callsOf(['lookup-1', 'lookup']), usage: {
    source: 'provider', inputTokens: 3000, outputTokens: 1, totalTokens: 3001,
  } as const };
  const h = harness([frame, finalText('Must not be called')], new StubMcp(() => success({ records: [1, 2] })),
    { input: { limits: { maxTotalTokens: 5000 } } });
  const result = await run(h);
  assert.equal(h.model.requests.length, 1); assert.equal(result.status, 'partial');
  assert.equal(result.reason, 'token_limit'); assert.match(JSON.stringify(result.messages), /records/);
  // The notice says work was done, not that nothing is finished.
  assert.match(JSON.stringify(result.messages.at(-1)), /Sebagian langkah sudah berhasil/);
});
test('a limit after a successful action names it by title, never as unfinished work or by internal name', async () => {
  const titled = (alias: string, title: string) => {
    const tool = runtimeTool(alias);
    return { ...tool, definition: { ...tool.definition, title } };
  };
  const frame = { ...callsOf(['c1', 'find_employee'], ['c2', 'create_schedule']), usage: {
    source: 'provider', inputTokens: 3000, outputTokens: 1, totalTokens: 3001,
  } as const };
  const h = harness([frame, finalText('Must not be called')], new StubMcp(() => success({ ok: true })),
    { input: { limits: { maxTotalTokens: 5000 },
      tools: [titled('find_employee', 'Cari karyawan'), titled('create_schedule', 'Buat jadwal shift')] } });
  const result = await run(h);
  assert.equal(result.status, 'partial');
  const notice = JSON.stringify(result.messages.at(-1));
  assert.match(notice, /Langkah yang sudah berhasil: \*\*Cari karyawan\*\*, \*\*Buat jadwal shift\*\*/);
  assert.match(notice, /lanjut/);
  assert.doesNotMatch(notice, /create_schedule|find_employee|belum dipastikan selesai/);
});
test('saved run limits and cumulative token reservations survive serialization despite later env changes', () => {
  const plan = { model: 'test', maxModelCalls: 6, maxOutputTokens: 1024, limits: { maxTotalTokens: 30000 } };
  const state = initialState(plan, 100);
  state.budget = { ...state.budget, chargedTokens: 12345 };
  const restored = decodeState(encodeState(state));
  assert.equal(restored.limits.maxTotalTokens, 30000);
  assert.equal(restored.budget.chargedTokens, 12345);
  assert.equal(restored.maxModelCalls, 6);
});

test('near the token ceiling one closing call preserves tool evidence and omits tools', async () => {
  const frame = { ...callsOf(['lookup-1', 'lookup']), usage: {
    source: 'provider', inputTokens: 96000, outputTokens: 1, totalTokens: 96001,
  } as const };
  const mcp = new StubMcp(() => success({ evidence: 'original tool result' }));
  const h = harness([frame, finalText('Satu pemeriksaan selesai. Berikutnya, verifikasi hasil.')], mcp,
    { input: { limits: { maxTotalTokens: 100000 } } });
  const result = await run(h);
  const closing = h.model.requests[1]!;
  assert.equal(result.status, 'partial');
  assert.equal(result.reason, 'token_budget_closing');
  assert.equal(h.model.requests.length, 2);
  assert.equal(mcp.calls.length, 1);
  assert.deepEqual(closing.tools, []);
  assert.match(JSON.stringify(closing.messages), /token budget.*nearly exhausted/);
  assert.match(JSON.stringify(closing.messages), /original tool result/);
  assert.match(JSON.stringify(result.messages), /verifikasi hasil/);
  assert.match(JSON.stringify(result.messages), /token_budget_closing.*Kirim \*\*lanjut\*\*/);
  assert.doesNotMatch(JSON.stringify(result.messages), /Ketik \*\*lanjut/, 'viper-ui would replace the answer by its limit card');
});

test('a closing model that attempts another tool receives a plain budget stop without dispatch', async () => {
  const frame = { ...callsOf(['lookup-1', 'lookup']), usage: {
    source: 'provider', inputTokens: 96000, outputTokens: 1, totalTokens: 96001,
  } as const };
  const mcp = new StubMcp(() => success({ evidence: 'written' }));
  const h = harness([frame, callsOf(['save-2', 'save'])], mcp, { input: { limits: { maxTotalTokens: 100000 } } });
  const result = await run(h);
  assert.equal(result.reason, 'token_limit');
  assert.equal(mcp.calls.length, 1);
  // The clients show their continue button on this wording.
  assert.match(JSON.stringify(result.messages.at(-1)), /token_budget_closing.*Sebagian langkah sudah berhasil.*batas token.*Ketik \*\*lanjut/);
});

test('a growing run compacts in batches and keeps working with the latest tool evidence', async () => {
  const steps = 40;
  const frames = Array.from({ length: steps }, (_, index) => callsOf([`read-${index}`, 'lookup', { index }]));
  let index = 0;
  const declaration = 'declare interface TerminalEvidenceBatchToken extends ParentSyntheticStructure {}\n';
  const mcp = new StubMcp(() => success({ evidence: `result-${index++} ${declaration.repeat(400)}` }));
  const h = harness([...frames, finalText('All evidence processed')], mcp, { input: {
    maxModelCalls: steps + 1,
    limits: { maxSteps: 60, maxToolCalls: steps, maxTotalTokens: 15_000_000, maxTotalOutputBytes: 10_000_000 },
    context: { windowTokens: 1_000_000, compactAtTokens: 102_000, maxInputBytes: 4_194_304, framingReserveTokens: 4096 },
  } });
  const result = await run(h);
  assert.equal(result.reason, 'final_answer');
  assert.equal(mcp.calls.length, steps);
  const checkpoints = h.events.flatMap(event => event.type === 'model_call_started' && event.contextCheckpoint
    ? [event.contextCheckpoint] : []);
  const compacted = checkpoints.findIndex(checkpoint => (checkpoint.intraTurn?.length ?? 0) > 0);
  assert.ok(compacted > 0 && compacted < steps);
  assert.ok(checkpoints[compacted]!.report.beforeTokens < 120_000);
  assert.ok(checkpoints[compacted]!.report.afterTokens < checkpoints[compacted]!.report.beforeTokens);
  assert.deepEqual(checkpoints[compacted + 1]!.intraTurn, checkpoints[compacted]!.intraTurn);
  const batches = checkpoints.filter((checkpoint, i) =>
    JSON.stringify(checkpoint.intraTurn) !== JSON.stringify(checkpoints[i - 1]?.intraTurn));
  assert.ok(batches.length <= 7, `expected at most seven batches, got ${batches.length}`);
  assert.match(JSON.stringify(h.model.requests.at(-1)?.messages.at(-1)), new RegExp(`result-${steps - 1} declare interface`));
  assert.match(JSON.stringify(result.messages), /result-0 declare interface/);
});

test('a closing call compacts older evidence when the remaining run budget cannot fit it', async () => {
  const read = (index: number, inputTokens: number) => ({
    ...callsOf([`read-${index}`, 'lookup', { index }]),
    usage: { source: 'provider', inputTokens, outputTokens: 1, totalTokens: inputTokens + 1 } as const,
  });
  let index = 0;
  const mcp = new StubMcp(() => success({ evidence: `result-${index++} ${'type declaration '.repeat(1150)}` }));
  const h = harness([read(0, 90_000), read(1, 42_000), finalText('Findings preserved.')], mcp, { input: {
    maxOutputTokens: 1024, limits: { maxTotalTokens: 150_000 }, context: { windowTokens: 120_000 },
  } });
  const result = await run(h);
  assert.equal(result.reason, 'token_budget_closing');
  assert.equal(h.model.requests.length, 3);
  assert.deepEqual(h.model.requests[2]?.tools, []);
  const prompt = JSON.stringify(h.model.requests[2]?.messages);
  assert.match(prompt, /Tool output compacted/);
  assert.match(prompt, /result-1 type declaration/);
  assert.match(JSON.stringify(result.messages), /result-0 type declaration/);
});

test('the root can spend its closing reserve after a sibling wins the final work reservation', async () => {
  let workRemaining = 45_000;
  const phases: string[] = [];
  const observe = (event: RuntimeEvent) => {
    if (event.type !== 'model_call_started') return;
    phases.push(event.taskTokens ?? 'local');
    if (event.taskTokens === 'work') {
      workRemaining = 0;
      throw new TaskTokenAdmissionDenied();
    }
  };
  const h = harness([finalText('Progres tersimpan. Verifikasi masih perlu dilanjutkan.')], new StubMcp(() => success({})), {
    input: { maxOutputTokens: 16_384, limits: { maxTotalTokens: 15_000_000 } },
    deps: { taskTokens: async () => ({ root: true, closing: false, remaining: 85_000, workRemaining }), onEvent: observe },
  });
  const result = await run(h);
  assert.deepEqual(phases, ['work', 'closing']);
  assert.equal(h.model.requests.length, 1);
  assert.equal(h.model.requests[0]?.maxOutputTokens, 1024);
  assert.deepEqual(h.model.requests[0]?.tools, []);
  assert.equal(result.status, 'partial');
  assert.equal(result.reason, 'token_budget_closing');
  assert.match(JSON.stringify(result.messages), /Verifikasi masih perlu/);
});

test('exhaustion and failure of the closing model both persist a short partial message', async () => {
  const rejected = { ok: false, error: { code: 'rate_limited', message: 'fixture', retryable: true },
    usage: { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } } as const;
  for (const remaining of [0, 40_000]) {
    const h = harness([rejected], new StubMcp(() => success({})), {
      deps: { taskTokens: async () => ({ root: true, closing: false, remaining, workRemaining: 0 }) },
    });
    const result = await run(h);
    assert.equal(h.model.requests.length, remaining === 0 ? 0 : 1);
    assert.equal(result.status, 'partial');
    assert.equal(result.reason, 'token_limit');
    assert.match(JSON.stringify(result.messages), /token_budget_closing.*batas token.*Ketik \*\*lanjut/);
  }
});

test('an unexpected closing provider exception still leaves a user-visible partial response', async () => {
  const h = harness([], new StubMcp(() => success({})), {
    deps: { taskTokens: async () => ({ root: true, closing: false, remaining: 40_000, workRemaining: 0 }) },
  });
  const result = await run({ ...h, deps: { ...h.deps, model: { capabilities: h.model.capabilities,
    generate: async () => { throw new Error('private provider diagnostic'); } } } });
  assert.equal(result.status, 'partial');
  assert.match(JSON.stringify(result.messages), /batas token.*Ketik \*\*lanjut/);
  assert.doesNotMatch(JSON.stringify(result.messages), /private provider diagnostic/);
});

test('a conversation above half the budget still works with tools, then closes instead of stopping hard', async () => {
  const history = 'percakapan lama '.repeat(11_000);
  const cached = (id: string, cacheReadTokens: number) => ({ ...callsOf([id, 'lookup', { id }]), usage: {
    source: 'provider', inputTokens: 60_000, outputTokens: 200, totalTokens: 60_200, cacheReadTokens, cacheWriteTokens: 60_000 - cacheReadTokens,
  } as const });
  const mcp = new StubMcp(() => success({ evidence: 'ok' }));
  const h = harness([cached('a', 0), cached('b', 59_000), finalText('Selesai')], mcp, { input: {
    maxOutputTokens: 2048, limits: { maxTotalTokens: 100_000 }, instructions: [{ id: 'long' as never, role: 'system', content: [{ type: 'text', text: history }] }] } });
  const result = await run(h);
  assert.ok(h.model.requests[0]!.tools.length > 0, 'the first call keeps its tools');
  assert.equal(mcp.calls.length, 2);
  assert.notEqual(result.reason, 'token_limit');
});
