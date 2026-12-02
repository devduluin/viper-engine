import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, run, runtimeTool, StubMcp, success, finalText, callsOf } from './harness.js';
import { initialState, encodeState, decodeState } from '../../../src/application/durable/state.js';

test('unaffordable prompt stops before any model/tool request and appends a bounded stop notice', async () => {
  const h = harness([], new StubMcp(() => success({})), { input: { limits: { maxTotalTokens: 1 } } });
  const result = await run(h);
  assert.equal(result.reason, 'token_limit'); assert.equal(h.model.requests.length, 0);
  assert.match(JSON.stringify(result.messages), /batas token/);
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
