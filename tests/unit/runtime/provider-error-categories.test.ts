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
