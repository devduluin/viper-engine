import assert from 'node:assert/strict';
import test from 'node:test';
import { providerDiagnostic } from '../../src/adapters/models/diagnostic.js';
import { validateModelFinish } from '../../src/adapters/persistence/postgres/execution-validation.js';

// A rejection the store refuses made the step throw on every redelivery until the run was dead-lettered.
test('every provider diagnostic can be stored', () => {
  for (const message of ['some rejection', 'prompt is too long: 250000 tokens > 200000', 'max_tokens: 9 > 8', 'thinking', undefined]) {
    const failureDetail = providerDiagnostic({ status: 400, requestID: `req_${'a'.repeat(200)}`,
      error: { error: { type: 'invalid_request_error'.repeat(5), message } } });
    assert.doesNotThrow(() => validateModelFinish({ outcome: 'failed', failureCode: 'unsupported', failureDetail: failureDetail!,
      usage: { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } } as never), failureDetail);
  }
});
