import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, encodeState, decodeState } from '../../../src/application/durable/state.js';
import { callsOf, finalText, harness, run, StubMcp, success } from './harness.js';

for (const steps of [25, 60, 100]) {
  test(`reserves step ${steps} for a partial answer without tools`, async () => {
    const frames = Array.from({ length: steps - 1 }, (_, index) => callsOf([`lookup-${index}`, 'lookup', { index }]));
    const mcp = new StubMcp(() => success({ count: 42 }));
    const loop = harness([...frames, finalText('Hasil yang ditemukan: 42.')], mcp, {
      input: { maxModelCalls: steps, limits: { maxSteps: steps, maxToolCalls: steps, reserveFinalStep: true } },
    });
    const result = await run(loop);
    assert.equal(result.modelCalls, steps);
    assert.equal(mcp.calls.length, steps - 1);
    assert.deepEqual(loop.model.requests.at(-1)?.tools, []);
    assert.match(JSON.stringify(loop.model.requests.at(-1)?.messages), /step limit.*count/);
    assert.equal(result.status, 'partial');
    assert.equal(result.reason, 'step_limit');
    assert.match(JSON.stringify(result.messages.at(-1)), /step_limit.*Hasil yang ditemukan: 42/);
  });
}

test('keeps a visible partial result if the final step attempts a tool', async () => {
  const mcp = new StubMcp(() => success({ progress: true }));
  const loop = harness([callsOf(['lookup-1', 'lookup']), callsOf(['write-1', 'save'])], mcp, {
    input: { limits: { maxSteps: 2, reserveFinalStep: true } },
  });
  const result = await run(loop);
  assert.equal(result.status, 'partial');
  assert.equal(result.reason, 'step_limit');
  assert.equal(mcp.calls.length, 1);
  assert.match(JSON.stringify(result.messages.at(-1)), /step_limit.*batas jumlah langkah/);
});

test('round-trips the closing-step policy with durable limits', () => {
  const state = initialState({ model: 'test', maxModelCalls: 25, maxOutputTokens: 1024,
    limits: { maxSteps: 25, reserveFinalStep: true } }, 100);
  assert.equal(decodeState(encodeState(state)).limits.reserveFinalStep, true);
});

test('gives the final step-limit closing call up to 8192 output tokens instead of 1024', async () => {
  const mcp = new StubMcp(() => success({ ok: true }));
  const loop = harness([callsOf(['lookup-1', 'lookup']), finalText('Ringkasan AI berhasil selesai.')], mcp, {
    input: { maxOutputTokens: 8192, maxModelCalls: 2, limits: { maxSteps: 2, maxToolCalls: 2, reserveFinalStep: true } },
  });
  const result = await run(loop);
  assert.equal(result.status, 'partial');
  assert.equal(result.reason, 'step_limit');
  assert.equal(loop.model.requests.at(-1)?.maxOutputTokens, 8192);
  assert.match(JSON.stringify(result.messages.at(-1)), /Ringkasan AI berhasil selesai/);
});
