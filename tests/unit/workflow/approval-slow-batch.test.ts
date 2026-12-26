import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TestClock } from '../../support/agent/identity.js';
import { callsOf, finalText, StubMcp, success } from '../runtime/harness.js';
import { workflow } from './fixtures.js';

test('an accepted call still runs after a slow earlier call of the same batch', async () => {
  const clock = new TestClock();
  const mcp = new StubMcp(() => { clock.advance(30 * 60_000); return success({}); });
  const h = workflow([callsOf(['c1', 'save', { text: 'a' }], ['c2', 'save', { text: 'b' }], ['c3', 'save', { text: 'c' }]), finalText('done')], mcp,
    { deps: { clock }, input: { limits: { maxDurationMs: 86_400_000 } } });
  const session = await h.start();
  let view = session.snapshot(h.input.scope);
  for (const action of view.actions) {
    if (action.kind !== 'approval_required') continue;
    view = await session.decideApproval(h.input.scope, { approvalId: action.approvalId, expectedRevision: action.revision,
      binding: action.binding, decision: 'accept' });
  }
  const result = await session.resume(h.input.scope, view.revision);
  assert.equal(result.status, 'completed');
  assert.deepEqual(mcp.calls.map(call => call.toolCallId), ['c1', 'c2', 'c3']);
});
