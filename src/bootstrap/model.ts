import Anthropic from '@anthropic-ai/sdk';
import { AnthropicModelGateway } from '../adapters/models/anthropic/gateway.js';
import type { AnthropicToolSearchOptions } from '../adapters/models/anthropic/tool-search.js';
import type { Clock } from '../contracts/identity/ports.js';
import type { AnthropicModelConfig } from './model-config.js';
import { isSqlitePool } from './database-dialect.js';

/** Effort the user chose for a run (runs.effort); undefined = the configured default. */
export type RunEffortLookup = (runId: string) => Promise<'low' | 'medium' | 'high' | undefined>;

/** Reads runs.effort; hosts pass it to createConfiguredModelBinding so the composer's choice reaches the model. */
export function runEffortFromDatabase(pool: { query(text: string, values?: unknown[]): Promise<{ rows: readonly unknown[] }> }): RunEffortLookup {
  const parameter = isSqlitePool(pool) ? '?' : '$1';
  return async (runId) => {
    const result = await pool.query(`SELECT effort FROM viper_engine.runs WHERE id = ${parameter}`, [runId]);
    const value = (result.rows[0] as { effort?: unknown } | undefined)?.effort;
    return value === 'low' || value === 'medium' || value === 'high' ? value : undefined;
  };
}

export const systemClock: Clock = Object.freeze({ now: () => Date.now() });

/** Composition root for the model provider; the key goes straight into the SDK client. */
export function createModelGateway(config: AnthropicModelConfig, clock: Clock = systemClock,
  runEffort?: RunEffortLookup, toolSearch?: AnthropicToolSearchOptions): AnthropicModelGateway {
  const client = new Anthropic({ apiKey: config.apiKey, maxRetries: config.maxRetries });
  return new AnthropicModelGateway({
    api: client.beta.messages, clock,
    ...(toolSearch === undefined ? {} : { toolSearch }),
    // Prompt-cache diagnostics, logged only for calls that wrote a large part of the request to the cache.
    onDiagnostics: event => { if (event.cacheWriteTokens > 20_000) console.warn(JSON.stringify({ event: 'viper_anthropic_cache_write', ...event })); },
    ...(runEffort === undefined ? {} : { resolveEffort: (request: { readonly runId: string }) => runEffort(request.runId) }),
    settings: { effort: config.effort, fallbacks: config.fallbacks,
      ...(config.promptCache.enabled ? { promptCache: { ttl: config.promptCache.ttl } } : {}) },
  });
}
