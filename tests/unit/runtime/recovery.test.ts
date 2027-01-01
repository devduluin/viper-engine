import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelResult } from '../../../src/contracts/models/gateway.js';
import { callsOf, finalText, harness, run, StubMcp, success, USAGE } from './harness.js';

const cutOff: ModelResult = { ok: false, error: { code: 'output_limit', message: 'Model output reached max_tokens', retryable: false }, usage: USAGE };
const text = (value: { content: readonly { type: string; text?: string }[] }) => value.content.map(block => block.text ?? '').join('');

test('a cut-off answer is retried with a larger output allowance and a transient instruction, then the run completes', async () => {
  const mcp = new StubMcp(() => success({}));
  const h = harness([cutOff, finalText('Done in pieces')], mcp, { input: { maxOutputTokens: 1000 } });
  const result = await run(h);
  assert.deepEqual([result.status, result.reason], ['completed', 'final_answer']);
  assert.equal(result.modelCalls, 2, 'the retry is an ordinary charged model call');
  assert.equal(h.model.requests[0]?.maxOutputTokens, 1000);
  assert.equal(h.model.requests[1]?.maxOutputTokens, 2000);
  const hint = h.model.requests[1]?.messages.find(message => message.role === 'system' && text(message).includes('cut off'));
  assert.ok(hint, 'the retry tells the model to split the work');
  assert.deepEqual(result.messages.map(message => message.role), ['assistant'], 'the hint is never stored as history');
});

test('cut-off retries are bounded; the run then fails as a model failure without dispatching', async () => {
  const mcp = new StubMcp(() => assert.fail('no dispatch'));
  const result = await run(harness([cutOff, cutOff, cutOff], mcp, { input: { maxOutputTokens: 1000 } }));
  assert.deepEqual([result.status, result.reason], ['failed', 'model_failure']);
  assert.equal(result.modelCalls, 3);
});

test('an unusable response is retried once and a valid one continues the run; recovery resets after success', async () => {
  const mcp = new StubMcp(() => success({ ok: true }));
  const h = harness([callsOf(['c1', 'lookup']), callsOf(['c1', 'lookup']), callsOf(['c2', 'lookup']), finalText('All good')], mcp);
  const result = await run(h);
  assert.deepEqual([result.status, result.reason], ['completed', 'final_answer']);
  assert.deepEqual(mcp.calls.map(call => call.toolCallId), ['c1', 'c2']);
  assert.equal(h.model.requests[3]?.messages.some(message => message.role === 'system' && text(message).includes('could not be used')), false,
    'the transient instruction is gone once a response was usable');
});

test('two unusable responses in a row are still recovered; the third ends the run as invalid', async () => {
  // 2026-12-05: 12 of 57 failed runs were invalid_model_response after a single retry.
  const recovered = await run(harness([callsOf(['c1', 'lookup']), callsOf(['c1', 'lookup']), callsOf(['c1', 'lookup']), finalText('ok')],
    new StubMcp(() => success({ ok: true }))));
  assert.deepEqual([recovered.status, recovered.reason], ['completed', 'final_answer']);
  const exhausted = await run(harness([callsOf(['c1', 'lookup']), callsOf(['c1', 'lookup']), callsOf(['c1', 'lookup']), callsOf(['c1', 'lookup'])],
    new StubMcp(() => success({ ok: true }))));
  assert.deepEqual([exhausted.status, exhausted.reason], ['failed', 'invalid_model_response']);
});

// Observed live 2027-01-01: an adapter could not read one answer (`invalid_response`) and the whole run failed on the spot,
// while the same defect found by the engine itself ('invalid') was retried. Both share one bounded path.
const unreadable: ModelResult = { ok: false, error: { code: 'invalid_response', message: 'Model returned an invalid tool call or no usable content',
  retryable: false }, usage: USAGE };

test('an answer the adapter could not read is retried with the transient instruction, then the run completes', async () => {
  const h = harness([unreadable, finalText('Readable now')], new StubMcp(() => assert.fail('no dispatch')), { input: { maxOutputTokens: 1000 } });
  const result = await run(h);
  assert.deepEqual([result.status, result.reason, result.modelCalls], ['completed', 'final_answer', 2]);
  assert.ok(h.model.requests[1]?.messages.some(message => message.role === 'system' && text(message).includes('could not be used')));
  assert.equal(h.model.requests[1]?.maxOutputTokens, 1000, 'an unreadable answer does not raise the output allowance');
  assert.deepEqual(result.messages.map(message => message.role), ['assistant'], 'the hint is never stored as history');
});

test('unreadable answers are bounded: the third in a row ends the run as a model failure with its code', async () => {
  const h = harness([unreadable, unreadable, unreadable, finalText('must not be reached')], new StubMcp(() => assert.fail('no dispatch')));
  const result = await run(h);
  assert.deepEqual([result.status, result.reason, result.modelCalls], ['failed', 'model_failure', 3]);
  assert.deepEqual(h.events.find(item => item.type === 'run_stopped'),
    { type: 'run_stopped', status: 'failed', reason: 'model_failure', modelFailureCode: 'invalid_response' });
});

test('unreadable and invalid answers share one retry allowance', async () => {
  const mcp = new StubMcp(() => success({ ok: true }));
  const result = await run(harness([callsOf(['c1', 'lookup']), callsOf(['c1', 'lookup']), unreadable, unreadable, finalText('never')], mcp));
  assert.deepEqual([result.status, result.reason, result.modelCalls], ['failed', 'model_failure', 4]);
  assert.equal(mcp.calls.length, 1, 'no tool call is dispatched twice');
});

test('reaching a limit ends with an explanation and a way to continue instead of a bare failure', async () => {
  const mcp = new StubMcp(() => success({ ok: true }));
  const result = await run(harness([callsOf(['a', 'lookup']), callsOf(['b', 'lookup']), finalText('never')], mcp, { input: { maxModelCalls: 2 } }));
  assert.deepEqual([result.status, result.reason], ['failed', 'model_call_limit']);
  const last = result.messages.at(-1);
  assert.equal(last?.role, 'assistant');
  assert.match(text(last!), /batas jumlah panggilan model/); assert.match(text(last!), /lanjut/);
});

const unreachable: ModelResult = { ok: false, error: { code: 'transport', message: 'Model provider unreachable', retryable: true }, usage: USAGE };

test('expired model credentials stop without retry and retain a safe failure code', async () => {
  const failed: ModelResult = { ok: false, error: { code: 'authentication_required', message: 'private provider detail', retryable: false }, usage: USAGE };
  const h = harness([failed], new StubMcp(() => assert.fail('no dispatch')));
  const result = await run(h);
  assert.equal(result.modelCalls, 1);
  const event = h.events.find(item => item.type === 'run_stopped');
  assert.deepEqual(event, { type: 'run_stopped', status: 'failed', reason: 'model_failure', modelFailureCode: 'authentication_required' });
});

test('non-retryable transport/rate-limit/timeout failures stop immediately without retry', async () => {
  for (const code of ['transport', 'rate_limited', 'timeout'] as const) {
    const failed: ModelResult = { ok: false, error: { code, message: `${code} non-retryable`, retryable: false }, usage: USAGE };
    const h = harness([failed, finalText('must not retry')], new StubMcp(() => assert.fail('no dispatch')), { deps: { retryDelaysMs: [1, 1] } });
    const result = await run(h);
    assert.deepEqual([result.status, result.reason, result.modelCalls], ['failed', 'model_failure', 1]);
  }
});

test('a transient provider failure (network, overload) waits and retries, then the run continues', async () => {
  const mcp = new StubMcp(() => success({}));
  const h = harness([unreachable, unreachable, finalText('Back online')], mcp, { deps: { retryDelaysMs: [1, 1, 1] } });
  const result = await run(h);
  assert.deepEqual([result.status, result.reason], ['completed', 'final_answer']);
  assert.equal(result.modelCalls, 3);
});

test('a provider that stays unreachable ends with a pause notice and a way to continue', async () => {
  const mcp = new StubMcp(() => assert.fail('no dispatch'));
  const result = await run(harness([unreachable, unreachable], mcp, { deps: { retryDelaysMs: [1] } }));
  assert.deepEqual([result.status, result.reason], ['failed', 'model_failure']);
  const last = result.messages.at(-1);
  assert.equal(last?.role, 'assistant'); assert.match(text(last!), /tidak dapat dihubungi/); assert.match(text(last!), /lanjut/);
});

test('transient retries charge each attempt against token limits instead of hiding usage', async () => {
  const chargedFailure: ModelResult = {
    ok: false,
    error: { code: 'transport', message: 'provider drop', retryable: true },
    usage: { source: 'provider', inputTokens: 3000, outputTokens: 25, totalTokens: 3025 },
  };
  const mcp = new StubMcp(() => assert.fail('no dispatch'));
  const h = harness(
    [chargedFailure, chargedFailure, chargedFailure, chargedFailure, chargedFailure, chargedFailure, chargedFailure],
    mcp,
    { input: { limits: { maxTotalTokens: 20_000 }, maxOutputTokens: 512 }, deps: { retryDelaysMs: [1, 1, 1, 1, 1, 1] } },
  );
  const result = await run(h);
  assert.equal(result.reason, 'token_limit');
  assert.equal(h.model.requests.length, result.modelCalls);
  assert.ok(result.modelCalls <= 6, `must stop within 20_000 tokens, ran ${result.modelCalls} calls`);
});

test('a transient wait never runs past the run deadline and Stop cancels it', async () => {
  const mcp = new StubMcp(() => assert.fail('no dispatch'));
  const late = await run(harness([unreachable], mcp, { deps: { retryDelaysMs: [600_000] } }));
  assert.equal(late.reason, 'model_failure', 'a wait beyond the deadline is not attempted');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const stopped = await run(harness([unreachable, finalText('never')], mcp, { input: { signal: controller.signal }, deps: { retryDelaysMs: [60_000] } }));
  assert.equal(stopped.status, 'cancelled');
});

// Observed live 2026-12-31: Qwen (DashScope) refused a request with `data_inspection_failed` after a tool result and the
// run failed at once. The refusal is a screening of a sound, unbilled request, so it is retried on the bounded transient
// path like a network hiccup — for every provider that reports it, not just Qwen.
const contentRefusal: ModelResult = {
  ok: false,
  error: { code: 'unsupported', message: 'Model provider rejected the request (400)', retryable: true, unbilled: true,
    diagnostic: '400 data_inspection_failed req_7415 cause=content_inspection' },
  usage: USAGE,
};

test('a provider content-inspection refusal waits and retries, then the run continues', async () => {
  const mcp = new StubMcp(() => success({}));
  const h = harness([contentRefusal, finalText('Answered after the retry')], mcp, { deps: { retryDelaysMs: [1, 1] } });
  const result = await run(h);
  assert.deepEqual([result.status, result.reason], ['completed', 'final_answer']);
  assert.equal(result.modelCalls, 2, 'the retry is an ordinary model call');
});

test('a content-inspection refusal that keeps refusing is bounded and ends as model_failure', async () => {
  const mcp = new StubMcp(() => assert.fail('no dispatch'));
  const result = await run(harness([contentRefusal, contentRefusal], mcp, { deps: { retryDelaysMs: [1] } }));
  assert.deepEqual([result.status, result.reason], ['failed', 'model_failure']);
  assert.equal(result.modelCalls, 2);
});

test('another rejected request without the content-inspection cause is not retried', async () => {
  const refused: ModelResult = { ok: false, error: { code: 'unsupported', message: 'Model provider rejected the request (400)',
    retryable: true, unbilled: true, diagnostic: '400 invalid_request_error cause=prompt_too_long:214933>200000' }, usage: USAGE };
  const result = await run(harness([refused, finalText('must not retry')], new StubMcp(() => assert.fail('no dispatch')),
    { deps: { retryDelaysMs: [1, 1] } }));
  assert.deepEqual([result.status, result.reason, result.modelCalls], ['failed', 'model_failure', 1]);
});
