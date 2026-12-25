import assert from 'node:assert/strict';
import test from 'node:test';
import { runEffortFromDatabase } from '../../../src/bootstrap/model.js';
import { parseModelConfig } from '../../../src/bootstrap/model-config.js';

const key = { ANTHROPIC_API_KEY: 'test-key' };

test('model config reads the key and defaults to claude-opus-5-5, medium effort, fallbacks on', () => {
  assert.deepEqual(parseModelConfig(key), {
    provider: 'anthropic', apiKey: 'test-key', model: 'claude-opus-5-5', effort: 'medium', fallbacks: true, maxRetries: 0, promptCache: { enabled: true, ttl: '5m', keepAlivePings: 3 },
  });
  const custom = parseModelConfig({ ...key, VIPER_MODEL: 'claude-sonnet-5-5', VIPER_MODEL_EFFORT: 'high', VIPER_MODEL_FALLBACKS: 'false', VIPER_MODEL_MAX_RETRIES: '0' });
  assert.deepEqual([custom.model, custom.effort, custom.fallbacks, custom.maxRetries], ['claude-sonnet-5-5', 'high', false, 0]);
  assert.deepEqual(parseModelConfig({ ...key, VIPER_MODEL_PROMPT_CACHE: 'false' }).promptCache, { enabled: false, ttl: '5m', keepAlivePings: 3 });
  assert.deepEqual(parseModelConfig({ ...key, VIPER_MODEL_PROMPT_CACHE: 'TRUE', VIPER_MODEL_PROMPT_CACHE_TTL: '1H' }).promptCache, { enabled: true, ttl: '1h', keepAlivePings: 3 });
});

test('missing key and invalid settings are rejected; the key never appears in errors', () => {
  assert.throws(() => parseModelConfig({}), /ANTHROPIC_API_KEY is required/);
  assert.throws(() => parseModelConfig({ ANTHROPIC_API_KEY: '  ' }), /ANTHROPIC_API_KEY is required/);
  for (const [name, value, pattern] of [['VIPER_MODEL_PROVIDER', 'openai', /Unsupported/], ['VIPER_MODEL', 'Bad Model', /Invalid VIPER_MODEL/],
    ['VIPER_MODEL_EFFORT', 'extreme', /VIPER_MODEL_EFFORT/], ['VIPER_MODEL_FALLBACKS', 'yes', /VIPER_MODEL_FALLBACKS/],
    ['VIPER_MODEL_MAX_RETRIES', '10', /VIPER_MODEL_MAX_RETRIES/], ['VIPER_MODEL_PROMPT_CACHE', '5m', /VIPER_MODEL_PROMPT_CACHE/], ['VIPER_MODEL_PROMPT_CACHE_TTL', '10m', /VIPER_MODEL_PROMPT_CACHE_TTL/]] as const) {
    assert.throws(() => parseModelConfig({ ANTHROPIC_API_KEY: 'secret-value', [name]: value }), (error: Error) =>
      pattern.test(error.message) && !error.message.includes('secret-value'));
  }
});

test('cache keep-alive: configurable 0-9 pings; a run is active until its status is terminal or it is unknown', async () => {
  assert.equal(parseModelConfig({ ANTHROPIC_API_KEY: 'test-key', VIPER_MODEL_PROMPT_CACHE_KEEPALIVE: '0' }).promptCache.keepAlivePings, 0);
  assert.throws(() => parseModelConfig({ ANTHROPIC_API_KEY: 'test-key', VIPER_MODEL_PROMPT_CACHE_KEEPALIVE: '10' }), /KEEPALIVE/);
  const statuses: Record<string, string> = { a: 'running', b: 'waiting_for_approval', c: 'cancelled', d: 'completed' };
  const lookup = runEffortFromDatabase({ query: async (_text, values) => ({ rows: statuses[String(values?.[0])] === undefined ? [] : [{ status: statuses[String(values?.[0])] }] }) });
  assert.deepEqual(await Promise.all(['a', 'b', 'c', 'd', 'x'].map(id => lookup.active!(id))), [true, true, false, false, false]);
});
