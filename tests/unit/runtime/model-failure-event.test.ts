import assert from 'node:assert/strict';
import test from 'node:test';
import { eventPayload } from '../../../src/application/events/payload.js';
import type { ReplayItem } from '../../../src/contracts/events/replay.js';

test('terminal replay exposes only recognized model failure categories, never provider text', () => {
  for (const code of ['authentication_required', 'permission', 'rate_limited', 'timeout', 'transport', 'invalid_response', 'unsupported']) {
    const item = { event: { type: 'run.failed', payload: { revision: 3, reason: 'model_failure', modelFailureCode: code,
      detail: 'private-provider-detail' } } } as unknown as ReplayItem;
    const result = eventPayload(item);
    assert.deepEqual(result.reason, { code: code.toUpperCase(), message: 'Model provider request failed' });
    assert.doesNotMatch(JSON.stringify(result), /private-provider-detail/);
  }
});
