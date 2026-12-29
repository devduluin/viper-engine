import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseId } from '../../../src/contracts/identity/ids.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { parseRecoveryState } from '../../../src/agent/runtime/recovery-state.js';
import type { OutcomeVerdict, OutcomeVerifier } from '../../../src/agent/runtime/verification.js';
import type { RunLoopInput } from '../../../src/agent/runtime/types.js';
import { callsOf, decided, finalText, harness, run, runtimeTool, StubMcp, success, toolError, USAGE } from './harness.js';

const call = (id: string, name: string, item: string) => callsOf([id, name, { id: item }]);
const mcp = () => new StubMcp(() => success({ ok: true }));
const names = (stub: StubMcp) => stub.calls.map(item => `${item.tool.name}:${String(item.arguments['id'])}`);
const tools = [runtimeTool('lookup', 'lookup', true), runtimeTool('save')];
const shown = (messages: readonly Message[]) => JSON.stringify(messages);
const system = (messages: readonly Message[]) => messages.filter(m => m.role === 'system').map(m => JSON.stringify(m.content)).join('\n');
const user = (id: string, text: string): Message => ({ id: parseId('message', id), role: 'user', content: [{ type: 'text', text }] });

/** Proven by a save of A and B; until then the host names what is missing. */
const needs = (missing: OutcomeVerdict): OutcomeVerifier => (evidence, later) => {
  const saved = new Set(evidence.filter(item => item.tool.name === 'save').map(item => item.call.arguments['id']));
  return saved.has('A') && saved.has('B') ? (later.length > 0 ? 'covers_later_messages' : true) : missing;
};
/** Proven once the state was read back. */
const readBack: OutcomeVerifier = evidence => evidence.some(item => item.tool.name === 'lookup') ? true : 'uncertain';
const input = (verifyOutcome: OutcomeVerifier, extra: Partial<RunLoopInput> = {}) => ({ input: { tools, verifyOutcome, ...extra } });

test('unfinished work continues in the same run and the premature answer is never shown', async () => {
  const stub = mcp();
  const h = harness([call('a', 'save', 'A'), finalText('A dan B SAVED'), call('b', 'save', 'B'), finalText('Selesai')], stub, input(needs('unfinished')));
  const result = await run(h);
  assert.deepEqual([result.status, result.reason], ['completed', 'final_answer']);
  assert.deepEqual(names(stub), ['save:A', 'save:B'], 'the engine itself repeats nothing');
  assert.doesNotMatch(shown(result.messages), /A dan B SAVED/);
  assert.doesNotMatch(system(h.model.requests[1]!.messages), /not finished/);
  for (const index of [2, 3]) assert.match(system(h.model.requests[index]!.messages), /not finished/, 'the rule stays while work continues');
  assert.doesNotMatch(shown(result.messages), /not finished/, 'the instruction is not stored');
});

test('an answer without any tool call can also be sent back to work', async () => {
  const stub = mcp();
  const frames = [finalText('SAVED'), call('a', 'save', 'A'), call('b', 'save', 'B'), finalText('Selesai')];
  assert.equal((await run(harness(frames, stub, input(needs('unfinished'))))).status, 'completed');
});

test('continuing is bounded; a plain false still stops at once', async () => {
  const claims = [1, 2, 3, 4].map(n => finalText(`SAVED ${n}`));
  const bounded = await run(harness(claims, mcp(), input(needs('unfinished'))));
  assert.deepEqual([bounded.status, bounded.reason, bounded.modelCalls], ['partial', 'unverified_outcome', 3]);
  assert.doesNotMatch(shown(bounded.messages), /SAVED/);
  const stopped = await run(harness(claims, mcp(), input(needs(false))));
  assert.deepEqual([stopped.reason, stopped.modelCalls], ['unverified_outcome', 1]);
});

test('an uncertain outcome allows reads only until the state is confirmed', async () => {
  const stub = mcp();
  const h = harness([call('a', 'save', 'A'), finalText('SAVED'), call('again', 'save', 'A'), call('r', 'lookup', 'A'), finalText('Tersimpan')],
    stub, input(readBack));
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.deepEqual(names(stub), ['save:A', 'lookup:A'], 'the repeated write never reached the server');
  assert.equal(result.toolCalls.find(item => item.id === 'again')?.status, 'rejected');
});

test('sub-agents and client tools cannot act for an uncertain run', async () => {
  let spawned = 0; let invoked = 0;
  const agents = { profiles: [{ name: 'worker', description: 'x' }], spawn: async () => { spawned++; throw new Error('must not run'); },
    awaitedReports: async () => [], status: async () => [], cancel: async () => [], wait: async () => ({ settled: [], open: 0 }) };
  const clientTools = { definitions: async () => [{ name: 'client__click', inputSchema: { type: 'object' } }],
    invoke: async () => { invoked++; return { outcome: 'success' as const, data: {} }; } };
  const frames = [finalText('SAVED'), callsOf(['s', 'agent_spawn', { task: 't', profile: 'worker', key: 'k' }]),
    callsOf(['c', 'client__click']), callsOf(['r', 'lookup']), finalText('Tersimpan')];
  const h = harness(frames, mcp(), { ...input(readBack), deps: { agents: agents as never, clientTools } });
  assert.equal((await run(h)).status, 'completed');
  assert.deepEqual([spawned, invoked], [0, 0]);
});

test('an unknown remote effect turns unfinished work into a read-only check', async () => {
  // A durable host may let a run go on after a cut-off call; its report stays unknown.
  const stub = mcp();
  const budget = { steps: 1, toolCalls: 1, corrections: 0, modelOutputBytes: 0, toolOutputBytes: 0,
    repeated: [], calls: [], uncertain: [] };
  const resume = { budget, modelCalls: 1, reports: [{ id: parseId('tool_call', 'old'), name: 'save', status: 'unknown' as const }] };
  const result = await run(harness([finalText('SAVED'), call('again', 'save', 'A'), finalText('SAVED'), finalText('SAVED')], stub,
    input(needs('unfinished'), { resume })));
  assert.equal(result.reason, 'unknown_outcome');
  assert.deepEqual(names(stub), []);
});

test('a user message during the check lifts the read-only rule and gives the new goal its own attempts', async () => {
  const stub = mcp();
  let polls = 0;
  const steering = { take: async () => ++polls === 4 ? [user('steer', 'ya, simpan ulang')] : [] };
  const verify: OutcomeVerifier = (evidence, later) => later.length > 0 && evidence.length > 1 ? 'covers_later_messages' : 'uncertain';
  const h = harness([call('a', 'save', 'A'), finalText('SAVED'), callsOf(['r', 'missing']), call('again', 'save', 'A'), finalText('Selesai')],
    stub, { ...input(verify), deps: { steering } });
  assert.equal((await run(h)).status, 'completed');
  assert.deepEqual(names(stub), ['save:A', 'save:A']);
});

test('an uncertain run asks the user with a warning instead of guessing', async () => {
  const result = await run(harness([finalText('SAVED'), decided({ kind: 'needs_input', question: 'Buat ulang?' })], mcp(), input(readBack)));
  assert.equal(result.reason, 'needs_input');
  assert.match(result.question ?? '', /^Catatan: hasil tindakan belum terverifikasi/);
});

test('a limit reached with an uncertain outcome is not offered as a run to continue', async () => {
  // Hosts continue limit stops by themselves; a fresh run would not know that it must not write.
  const closing = await run(harness([call('a', 'save', 'A'), finalText('SAVED'), callsOf(['r', 'missing']), finalText('Sudah simpan A')], mcp(),
    input(readBack, { limits: { maxSteps: 4, reserveFinalStep: true } })));
  assert.deepEqual([closing.status, closing.reason], ['partial', 'unverified_outcome']);
  assert.match(shown(closing.messages.slice(-1)), /Sudah simpan A/);
  const hard = await run(harness([finalText('SAVED'), callsOf(['r', 'missing']), callsOf(['q', 'missing'])], mcp(),
    input(readBack, { limits: { maxToolCalls: 1 } })));
  assert.deepEqual([hard.status, hard.reason], ['partial', 'unverified_outcome']);
  for (const result of [closing, hard]) assert.doesNotMatch(shown(result.messages.slice(-1)), /lanjut|batas/i);
});

test('unfinished work at a limit keeps its limit reason, and no attempt starts without a working step left', async () => {
  const limits = { maxSteps: 3, reserveFinalStep: true };
  const none = await run(harness([call('a', 'save', 'A'), finalText('SAVED')], mcp(), input(needs('unfinished'), { limits })));
  assert.deepEqual([none.reason, none.modelCalls], ['unverified_outcome', 2]);
  const last = await run(harness([call('a', 'save', 'A'), finalText('SAVED'), call('c', 'save', 'C'), finalText('B belum')], mcp(),
    input(needs('unfinished'), { limits: { ...limits, maxSteps: 4 } })));
  assert.deepEqual([last.status, last.reason], ['partial', 'step_limit']);
});

test('model failures in between do not reset the attempts, and saved state is validated', async () => {
  const bad = { ok: false, error: { code: 'output_limit', message: 'cut off', retryable: false }, usage: USAGE } as const;
  const frames = [finalText('SAVED'), bad, finalText('SAVED'), finalText('SAVED'), finalText('SAVED')];
  const result = await run(harness(frames, mcp(), input(needs('unfinished'))));
  assert.equal(result.reason, 'unverified_outcome');
  assert.ok(result.modelCalls <= 4);
  const base = { outputRetries: 0, invalidRetries: 0, transientRetries: 0, boost: 1 };
  const outcome = { attempts: 1, mode: 'uncertain', later: 0 };
  assert.deepEqual(parseRecoveryState({ ...base, outcome }), { ...base, outcome });
  for (const forged of [{ ...outcome, mode: 'write' }, { ...outcome, attempts: 0 }, { ...outcome, text: 'x' }, 'uncertain']) {
    assert.throws(() => parseRecoveryState({ ...base, outcome: forged }));
  }
});

test('a failed read is not proof', async () => {
  const result = await run(harness([callsOf(['r', 'lookup']), finalText('ada'), finalText('ada'), finalText('ada')],
    new StubMcp(() => toolError()), input(readBack)));
  assert.notEqual(result.status, 'completed');
});
