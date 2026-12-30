import assert from 'node:assert/strict';
import test from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { providerDiagnostic } from '../../../src/adapters/models/diagnostic.js';
import { modelFailureFrom } from '../../../src/adapters/models/anthropic/errors.js';
import { modelFailureFrom as openaiFailure } from '../../../src/adapters/models/openai/errors.js';

const rejected = (message: string, type = 'invalid_request_error', status = 400) =>
  Anthropic.APIError.generate(status, { type: 'error', error: { type, message } }, message, new Headers({ 'request-id': 'req_011abc' }));

test('a provider rejection keeps status, error type, request id and a cause slug, never the provider message', () => {
  const error = rejected('prompt says SECRET-123');
  const failure = modelFailureFrom(error);
  assert.equal(failure.code, 'unsupported');
  assert.equal(failure.diagnostic, '400 invalid_request_error req_011abc cause=other');
  assert.ok(!JSON.stringify(failure).includes('SECRET'), 'provider text is never kept');
  assert.equal(modelFailureFrom(new Error('x')).diagnostic, undefined, 'non-provider errors carry no diagnostic');
  assert.equal(providerDiagnostic({ status: 529, error: { error: { type: 'overloaded error<script>' } } }), '529 overloadederrorscript');
});

test('the cause states why the request was refused, with the provider numbers and no prompt text', () => {
  const tooLong = modelFailureFrom(rejected('prompt is too long: 214933 tokens > 200000 maximum SECRET-BODY'));
  assert.equal(tooLong.diagnostic, '400 invalid_request_error req_011abc cause=prompt_too_long:214933>200000');
  assert.ok(!JSON.stringify(tooLong).includes('SECRET'), 'only the slug and numbers survive');

  const thinking = modelFailureFrom(rejected('messages.7.content.2: thinking blocks are not supported for this model'));
  assert.match(thinking.diagnostic ?? '', /cause=thinking_block_rejected$/);

  const maxTokens = modelFailureFrom(rejected('max_tokens: 40000 > 32000, which is the maximum allowed'));
  assert.match(maxTokens.diagnostic ?? '', /cause=max_tokens:40000>32000$/);

  const pairing = modelFailureFrom(rejected('tool_use ids were found without tool_result blocks immediately after: toolu_01'));
  assert.match(pairing.diagnostic ?? '', /cause=tool_use_without_result$/);

  // An unmatched refusal is still identifiable as a new, unknown failure mode.
  const unknown = modelFailureFrom(rejected('something unprecedented happened'));
  assert.match(unknown.diagnostic ?? '', /cause=other$/);
});

// Observed live on 2026-12-17 against the production key: the account had spent its whole workspace quota, so every
// request was refused with a 400 that mentions no content problem at all. Before this slug existed the whole class read
// `cause=other`, and Core's message claimed the model refused the input, which sent the diagnosis in the wrong direction.
test('an exhausted workspace quota is named as such, not mistaken for rejected content', () => {
  const quota = modelFailureFrom(rejected('You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.'));
  assert.equal(quota.code, 'unsupported');
  assert.match(quota.diagnostic ?? '', /cause=quota_exhausted$/);
  assert.ok(!JSON.stringify(quota).includes('2027-01-01'), 'the provider sentence is not kept');

  const credits = modelFailureFrom(rejected('Your credit balance is too low to access the API'));
  assert.match(credits.diagnostic ?? '', /cause=billing$/);
});

// Observed live 2026-12-31 on Qwen (DashScope): a sound request was refused with the error code `data_inspection_failed`
// right after a tool result, and the same model answered normally minutes later. The code is where this provider puts the
// reason, and the refusal is a screening of a sound request, so it is named and marked retryable (bounded by the
// runtime's transient retries) whichever provider issued it.
test('a provider content-inspection refusal is named from the error code and marked retryable', () => {
  const qwen = openaiFailure(OpenAI.APIError.generate(400, { error: { code: 'data_inspection_failed', type: 'data_inspection_failed',
    message: 'Input data may contain inappropriate content.' } }, 'private fixture', new Headers({ 'x-request-id': 'req_7415' })));
  assert.equal(qwen.code, 'unsupported');
  assert.match(qwen.diagnostic ?? '', /cause=content_inspection$/);
  assert.ok(!JSON.stringify(qwen).includes('inappropriate'), 'provider text is never kept');
  assert.equal(qwen.retryable, true);
  assert.equal(qwen.unbilled, true);

  const openai = openaiFailure(OpenAI.APIError.generate(400, { error: { message: 'The request was rejected because it was considered high risk',
    type: 'invalid_request_error', code: 'content_policy_violation' } }, 'x', new Headers()));
  assert.match(openai.diagnostic ?? '', /cause=content_inspection$/);
  assert.equal(openai.retryable, true);

  const anthropic = modelFailureFrom(rejected('Output blocked by content filtering policy'));
  assert.match(anthropic.diagnostic ?? '', /cause=content_inspection$/);
  assert.equal(anthropic.retryable, true);

  const badShape = openaiFailure(OpenAI.APIError.generate(400, { error: { message: 'max_tokens: 40000 > 32000' } }, 'x', new Headers()));
  assert.equal(badShape.retryable, false, 'a plain rejected request stays non-retryable');
});