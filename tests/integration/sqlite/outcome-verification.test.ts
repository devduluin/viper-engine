import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OutcomeVerifier } from '../../../src/agent/runtime/verification.js';
import { questionText } from '../../../src/application/api/question.js';
import { callsOf, decided, finalText } from '../../unit/runtime/harness.js';
import { answer, deliver, load, withRun } from './outcome-fixtures.js';

const hasA: OutcomeVerifier = evidence => evidence.some(item => item.call.arguments['id'] === 'A');
const covering: OutcomeVerifier = (evidence, later) => hasA(evidence, later) && later.length === 1 ? 'covers_later_messages' : false;

for (const [name, verify, reason] of [['ignored', hasA, 'unverified_outcome'], ['covered', covering, 'final_answer']] as const) {
  test('an answer that arrives while the run is paused is part of the verified goal: ' + name, async () => {
    await withRun(async (first, reopen) => {
      const paused = await deliver(first, [decided({ kind: 'needs_input', question: 'A sudah SAVED. Simpan B juga?' })], verify);
      assert.equal(paused.kind === 'settled' && paused.status, 'waiting_for_input');
      const question = (await load(first)).history.at(-1);
      assert.ok(question);
      assert.match(questionText(question), /^Catatan: hasil tindakan belum terverifikasi\./);
      await answer(first, 'ya, simpan B juga');
      const pool = await reopen();
      const done = await deliver(pool, [callsOf(['save-a', 'save', { id: 'A' }]), finalText('A dan B SAVED')], verify);
      assert.equal(done.kind === 'settled' && done.reason, reason);
      assert.equal((await load(pool)).run.status, reason === 'final_answer' ? 'completed' : 'partial');
    });
  });
}
