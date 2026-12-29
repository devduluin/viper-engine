import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RuntimeEvent } from '../../../src/agent/runtime/types.js';
import type { OutcomeVerifier } from '../../../src/agent/runtime/verification.js';
import { callsOf, decided, finalText, StubMcp, success } from '../../unit/runtime/harness.js';
import { answer, deliver, load, withRun } from './outcome-fixtures.js';

const readBack: OutcomeVerifier = (evidence, later) => evidence.some(item => item.tool.name === 'lookup')
  ? (later.length > 0 ? 'covers_later_messages' : true) : 'uncertain';
const save = (id: string) => callsOf([id, 'save', { id: 'A' }]);
const stub = () => new StubMcp(() => success({ saved: true }));
const sent = (mcp: StubMcp) => mcp.calls.map(item => item.tool.name);

/** Stops the worker right after the continuation was stored, before the next model request. */
function crashOnContinue() {
  const shutdown = new AbortController();
  return { signal: shutdown.signal, onEvent: (event: RuntimeEvent) => {
    if (event.type === 'model_recovery_updated' && event.recovery?.outcome !== undefined) shutdown.abort();
  } };
}

test('a restart keeps the read-only rule, also for a write that would only ask for approval', async () => {
  await withRun(async (first, reopen) => {
    const before = stub();
    await deliver(first, [save('a'), finalText('SAVED')], readBack, { mcp: before, ...crashOnContinue() });
    const stored = await load(first);
    assert.equal(stored.run.status, 'running');
    assert.doesNotMatch(JSON.stringify(stored.history), /SAVED/, 'the withheld answer is not stored');
    const pool = await reopen();
    const after = stub();
    const done = await deliver(pool, [save('again'), callsOf(['r', 'lookup', { id: 'A' }]), finalText('Tersimpan')], readBack,
      { mcp: after, policy: { decide: tool => tool.definition.ref.name === 'save' ? 'requires_approval' : 'execute' } });
    assert.equal(done.kind === 'settled' && done.status, 'completed', JSON.stringify(done));
    assert.deepEqual([sent(before), sent(after)], [['save'], ['lookup']]);
  });
});

test('attempts are counted across restarts', async () => {
  await withRun(async (first, reopen) => {
    await deliver(first, [finalText('SAVED')], () => 'unfinished', crashOnContinue());
    const done = await deliver(await reopen(), [1, 2, 3, 4].map(n => finalText(`SAVED ${n}`)), () => 'unfinished');
    assert.equal(done.kind === 'settled' && done.reason, 'unverified_outcome');
    const { modelCalls } = await load(await reopen()).then(saved => saved.execution?.state as unknown as { modelCalls: number });
    assert.equal(modelCalls, 3);
  });
});

test('the answer to a question asked during the check allows the write again', async () => {
  await withRun(async (first, reopen) => {
    const paused = await deliver(first, [finalText('SAVED'), decided({ kind: 'needs_input', question: 'Buat ulang?' })], readBack);
    assert.equal(paused.kind === 'settled' && paused.status, 'waiting_for_input');
    await answer(first, 'ya, buat ulang');
    const mcp = stub();
    const done = await deliver(await reopen(), [save('again'), callsOf(['r', 'lookup']), finalText('Tersimpan')], readBack, { mcp });
    assert.equal(done.kind === 'settled' && done.status, 'completed');
    assert.deepEqual(sent(mcp), ['save', 'lookup']);
  });
});
