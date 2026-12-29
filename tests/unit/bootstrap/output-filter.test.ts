import test from 'node:test';
import assert from 'node:assert/strict';
import { withOutputFilter } from '../../../src/bootstrap/output-filter.js';
import type { ModelGateway, ModelRequest, ModelStreamEvent } from '../../../src/contracts/models/gateway.js';
import type { ModelDecision } from '../../../src/contracts/models/decision.js';

const ID = '3f2c9a1e-8b7d-4c6e-9f10-2a3b4c5d6e7f';
const filter = (text: string) => text.replaceAll(ID, '[x]');
const request = { conversationId: 'c1', runId: 'r1', modelCallId: 'm1' } as unknown as ModelRequest;
const usage = { source: 'provider', inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;

function fakeGateway(chunks: string[], decision: ModelDecision): ModelGateway {
  return {
    capabilities: { toolCalling: true, streaming: true, structuredOutput: false, contentTypes: ['text'] },
    generate: async (req, options = {}) => {
      for (const text of chunks) await options.onEvent?.({ type: 'text_delta', modelCallId: req.modelCallId, text });
      return { ok: true, decision, usage };
    },
  };
}

test('live deltas are filtered whole even when a value is split across chunks', async () => {
  const half = ID.length / 2;
  const gateway = withOutputFilter(fakeGateway(['ID karyawan ', ID.slice(0, half), ID.slice(half), ' sudah aktif.'],
    { kind: 'final', content: [{ type: 'text', text: `ID karyawan ${ID} sudah aktif.` }] }), filter);
  const seen: ModelStreamEvent[] = [];
  const result = await gateway.generate(request, { onEvent: (event) => { seen.push(event); } });
  const streamed = seen.map((event) => (event.type === 'text_delta' ? event.text : '')).join('');
  assert.equal(streamed, 'ID karyawan [x] sudah aktif.');
  assert.ok(result.ok && result.decision.kind === 'final');
  assert.deepEqual(result.ok && result.decision.kind === 'final' && result.decision.content, [{ type: 'text', text: 'ID karyawan [x] sudah aktif.' }]);
});

test('questions and text next to tool calls are filtered; tool-call arguments are not', async () => {
  const toolCalls: ModelDecision = { kind: 'tool_calls', content: [{ type: 'text', text: `cek ${ID}` }],
    calls: [{ id: 't1', name: 'get', arguments: { id: ID } }] } as unknown as ModelDecision;
  const result = await withOutputFilter(fakeGateway([], toolCalls), filter).generate(request);
  assert.ok(result.ok && result.decision.kind === 'tool_calls');
  if (result.ok && result.decision.kind === 'tool_calls') {
    assert.deepEqual(result.decision.content, [{ type: 'text', text: 'cek [x]' }]);
    assert.deepEqual(result.decision.calls[0]?.arguments, { id: ID });
  }
  const question = await withOutputFilter(fakeGateway([], { kind: 'needs_input', question: `Pilih ${ID}?` }), filter).generate(request);
  assert.ok(question.ok && question.decision.kind === 'needs_input' && question.decision.question === 'Pilih [x]?');
});

test('a filter that throws hides the text instead of leaking it', async () => {
  const gateway = withOutputFilter(fakeGateway(['rahasia '], { kind: 'final', content: [{ type: 'text', text: 'rahasia' }] }), () => {
    throw new Error('bug');
  });
  const seen: string[] = [];
  const result = await gateway.generate(request, { onEvent: (event) => { if (event.type === 'text_delta') seen.push(event.text); } });
  assert.deepEqual(seen, ['']);
  assert.ok(result.ok && result.decision.kind === 'final' && result.decision.content[0]?.type === 'text' && result.decision.content[0].text === '');
});
