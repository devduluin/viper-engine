import assert from 'node:assert/strict';
import test from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { providerDiagnostic } from '../../../src/adapters/models/diagnostic.js';
import { modelFailureFrom } from '../../../src/adapters/models/anthropic/errors.js';

test('a provider rejection keeps status, error type and request id, never the provider message', () => {
  const body = { type: 'error', error: { type: 'invalid_request_error', message: 'prompt says SECRET-123' } };
  const error = Anthropic.APIError.generate(400, body, 'prompt says SECRET-123', new Headers({ 'request-id': 'req_011abc' }));
  const failure = modelFailureFrom(error);
  assert.equal(failure.code, 'unsupported');
  assert.equal(failure.diagnostic, '400 invalid_request_error req_011abc');
  assert.ok(!JSON.stringify(failure).includes('SECRET'), 'provider text is never kept');
  assert.equal(modelFailureFrom(new Error('x')).diagnostic, undefined, 'non-provider errors carry no diagnostic');
  assert.equal(providerDiagnostic({ status: 529, error: { error: { type: 'overloaded error<script>' } } }), '529 overloadederrorscript');
});
