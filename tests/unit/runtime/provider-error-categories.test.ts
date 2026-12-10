import assert from 'node:assert/strict';
import test from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { modelFailureFrom as anthropicFailure } from '../../../src/adapters/models/anthropic/errors.js';
import { modelFailureFrom as openaiFailure } from '../../../src/adapters/models/openai/errors.js';

test('Anthropic and OpenAI SDK failures normalize consistently without exposing provider content', () => {
  for (const [status, code, retryable] of [[401, 'authentication_required', false], [403, 'permission', false],
    [429, 'rate_limited', true], [500, 'transport', true]] as const) {
    const body = { error: { type: 'test_error', message: 'private fixture' } };
    const anthropic = anthropicFailure(Anthropic.APIError.generate(status, body, 'private fixture', new Headers()));
    const openai = openaiFailure(OpenAI.APIError.generate(status, body, 'private fixture', new Headers()));
    for (const failure of [anthropic, openai]) {
      assert.equal(failure.code, code);
      assert.equal(failure.retryable, retryable);
      assert.doesNotMatch(JSON.stringify(failure), /private fixture/);
    }
  }
});

test('only an HTTP rejection is marked unbilled; connection loss, timeout and abort stay conservative', () => {
  for (const status of [400, 401, 403, 429, 500, 503, 529]) {
    const body = { error: { type: 'test_error', message: 'private fixture' } };
    assert.equal(anthropicFailure(Anthropic.APIError.generate(status, body, 'x', new Headers())).unbilled, true, `anthropic ${status}`);
    assert.equal(openaiFailure(OpenAI.APIError.generate(status, body, 'x', new Headers())).unbilled, true, `openai ${status}`);
  }
  const midStream = [Anthropic.APIError.generate(undefined, { error: { type: 'overloaded_error' } }, 'x', undefined)];
  assert.equal(anthropicFailure(midStream[0]).unbilled, undefined, 'an error without an HTTP status came after the stream began');
  const lost = [new Anthropic.APIConnectionError({}), new Anthropic.APIConnectionTimeoutError({}), new Anthropic.APIUserAbortError()];
  for (const error of lost) assert.equal(anthropicFailure(error).unbilled, undefined, error.constructor.name);
  assert.equal(openaiFailure(new OpenAI.APIConnectionError({})).unbilled, undefined);
  assert.equal(openaiFailure(new OpenAI.APIConnectionTimeoutError()).unbilled, undefined);
  assert.equal(openaiFailure(new Error('boom')).unbilled, undefined);
});