import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseId } from '../../../src/contracts/identity/ids.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { ASK_USER, askRequestOf } from '../../../src/agent/runtime/ask-user.js';
import { finalAnswerStop } from '../../../src/agent/runtime/outcome.js';
import type { OutcomeVerifier } from '../../../src/agent/runtime/verification.js';
import { callsOf, decided, finalText, harness, run, StubMcp, success } from './harness.js';

const save = callsOf(['save-a', 'save', { id: 'A' }]);
const savedA: OutcomeVerifier = evidence => evidence.some(item => item.tool.name === 'save' && item.call.arguments['id'] === 'A');
const mcp = () => new StubMcp(() => success({ saved: true }));
const texts = (message: Message | undefined) => (message?.content ?? []).flatMap(b => b.type === 'text' ? [b.text] : []);
const user = (id: string, text: string): Message => ({ id: parseId('message', id), role: 'user', content: [{ type: 'text', text }] });
/** Delivers one steering message at the given poll; poll 1 precedes the first model call. */
function steerAt(turn: number, message = user('steer', 'simpan B juga')) {
  let polls = 0;
  return { steering: { take: async () => ++polls === turn ? [message] : [] } };
}

test('a plain question without proof says that nothing is verified and keeps the question', async () => {
  const frame = decided({ kind: 'needs_input', question: 'Invoice A sudah SAVED. Buat lagi?' });
  const result = await run(harness([frame], mcp(), { input: { verifyOutcome: savedA } }));
  assert.equal(result.status, 'waiting_for_input');
  const [text] = texts(result.messages.at(-1));
  assert.match(text ?? '', /^Catatan: hasil tindakan belum terverifikasi\./);
  assert.match(text ?? '', /Buat lagi\?$/);
  assert.equal(result.question, text, 'in-memory hosts show the same text as stored history');
});

test('a structured question carries the notice in its text and in its request, which stays valid', async () => {
  const options = [{ id: 'y', label: 'Ya' }, { id: 'n', label: 'Tidak' }];
  for (const context of [undefined, 'x'.repeat(500)]) {
    const args = { question: 'Invoice A sudah SAVED. Buat lagi?', options, ...(context === undefined ? {} : { context }) };
    const result = await run(harness([callsOf(['ask', ASK_USER, args])], mcp(), { input: { verifyOutcome: savedA } }));
    assert.equal(result.status, 'waiting_for_input');
    assert.match(texts(result.messages.at(-1))[0] ?? '', /^Catatan: hasil tindakan belum terverifikasi\./);
    const request = askRequestOf(result.messages.at(-1));
    assert.equal(request?.question, args.question);
    assert.equal(request?.options.length, 2);
    assert.match(request?.context ?? '', /^Catatan: hasil tindakan belum terverifikasi\./);
  }
});

test('questions stay untouched with proof or without a verifier', async () => {
  const ask = decided({ kind: 'needs_input', question: 'Kirim ke siapa?' });
  const proven = await run(harness([save, ask], mcp(), { input: { verifyOutcome: savedA } }));
  assert.deepEqual(texts(proven.messages.at(-1)), ['Kirim ke siapa?']);
  assert.deepEqual(texts((await run(harness([ask], mcp()))).messages.at(-1)), ['Kirim ke siapa?']);
});

test('an unproven step-limit summary is kept with a warning, its limit reason and the continue hint', async () => {
  const summary = 'Sudah 1 dari 3 invoice. Sisa B dan C.';
  const limits = { maxSteps: 2, reserveFinalStep: true };
  const result = await run(harness([save, finalText(summary)], mcp(), { input: { limits, verifyOutcome: () => false } }));
  assert.equal(result.status, 'partial');
  assert.equal(result.reason, 'step_limit');
  const parts = texts(result.messages.at(-1));
  assert.match(parts[0] ?? '', /belum terverifikasi/);
  assert.equal(parts[1], summary);
  assert.match(parts.at(-1) ?? '', /\*\*lanjut\*\*/);
  const afterCrash = JSON.parse(JSON.stringify(result.messages.at(-1)));
  assert.deepEqual(finalAnswerStop(result.toolCalls, afterCrash, result.messages), { status: 'partial', reason: 'step_limit' });
  const proven = await run(harness([save, finalText(summary)], mcp(), { input: { limits, verifyOutcome: savedA } }));
  assert.equal(texts(proven.messages.at(-1))[0], summary, 'a proven summary has no warning');
});

test('a check that ignores a later user message cannot confirm the run', async () => {
  for (const turn of [2, 3]) { // before the final model call, and while the answer is concluded
    const h = harness([save, finalText('A dan B SAVED'), finalText('A dan B SAVED')], mcp(),
      { input: { verifyOutcome: savedA }, deps: steerAt(turn) });
    const result = await run(h);
    assert.equal(result.reason, 'unverified_outcome');
    assert.doesNotMatch(JSON.stringify(result.messages.at(-1)), /SAVED/);
  }
});

test('a check that covers the later messages confirms only when the new goal is proven', async () => {
  const seen: string[][] = [];
  const both: OutcomeVerifier = (evidence, later) => {
    seen.push(later.flatMap(message => texts(message)));
    const ids = new Set(evidence.map(item => item.call.arguments['id']));
    return ids.has('A') && (later.length === 0 || ids.has('B')) ? 'covers_later_messages' : false;
  };
  const missing = await run(harness([save, finalText('A dan B SAVED')], mcp(), { input: { verifyOutcome: both }, deps: steerAt(2) }));
  assert.equal(missing.reason, 'unverified_outcome');
  assert.deepEqual(seen.at(-1), ['simpan B juga']);
  const frames = [save, callsOf(['save-b', 'save', { id: 'B' }]), finalText('A dan B SAVED')];
  const proven = await run(harness(frames, mcp(), { input: { verifyOutcome: both }, deps: steerAt(2) }));
  assert.equal(proven.status, 'completed');
  const alone = await run(harness([save, finalText('A SAVED')], mcp(), { input: { verifyOutcome: both } }));
  assert.equal(alone.status, 'completed');
  assert.deepEqual(seen.at(-1), [], 'the prompt of the run is not a later message');
});

test('a resumed run still counts user messages stored after its prompt', async () => {
  const base = harness([], mcp()).input.history;
  const prompt = user('run-prompt', 'simpan A');
  const history = { ...base, messages: [...base.messages, prompt, user('steer', 'simpan B juga')] };
  const result = await run(harness([save, finalText('SAVED')], mcp(),
    { input: { history, verifyOutcome: savedA, contextStartMessageId: prompt.id } }));
  assert.equal(result.reason, 'unverified_outcome');
});
