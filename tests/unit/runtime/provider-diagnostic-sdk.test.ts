import assert from 'node:assert/strict';
import test from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { modelFailureFrom } from '../../../src/adapters/models/anthropic/errors.js';

/**
 * Full path a real rejection takes: HTTP response -> SDK APIError -> modelFailureFrom -> stored diagnostic.
 * Anthropic's documented 400 bodies are replayed verbatim (with a secret planted in the free-text tail) to prove
 * the stored diagnostic names the cause without keeping any prompt content.
 */
async function rejectionFor(body: unknown): Promise<string | undefined> {
  const client = new Anthropic({
    apiKey: 'test-key-not-real', maxRetries: 0,
    fetch: async () => new Response(JSON.stringify(body), {
      status: 400, headers: { 'content-type': 'application/json', 'request-id': 'req_011Ci7X2XHUiPvq5oMTZRWZ2' },
    }),
  });
  try {
    await client.messages.create({ model: 'claude-opus-5-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
  } catch (error) {
    return modelFailureFrom(error).diagnostic;
  }
  return 'no-error';
}

test('a real 400 body yields an identifyable cause on the full SDK path', async () => {
  const tooLong = await rejectionFor({ type: 'error', error: {
    type: 'invalid_request_error', message: 'prompt is too long: 214933 tokens > 200000 maximum PROMPT-SECRET' } });
  assert.equal(tooLong, '400 invalid_request_error req_011Ci7X2XHUiPvq5oMTZRWZ2 cause=prompt_too_long:214933>200000');
  assert.ok(!String(tooLong).includes('PROMPT-SECRET'));

  const thinking = await rejectionFor({ type: 'error', error: {
    type: 'invalid_request_error',
    message: 'messages.203: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified PROMPT-SECRET' } });
  assert.match(String(thinking), /cause=thinking_block_rejected$/);

  const pairing = await rejectionFor({ type: 'error', error: {
    type: 'invalid_request_error',
    message: 'messages.199: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01ABC PROMPT-SECRET' } });
  assert.match(String(pairing), /cause=tool_use_without_result$/);

  const novel = await rejectionFor({ type: 'error', error: {
    type: 'invalid_request_error', message: 'a brand new restriction we have never seen PROMPT-SECRET' } });
  assert.match(String(novel), /cause=other$/, 'a new failure mode is still visible as cause=other');
});