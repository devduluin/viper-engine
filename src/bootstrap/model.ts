import Anthropic from '@anthropic-ai/sdk';
import { AnthropicModelGateway } from '../adapters/models/anthropic/gateway.js';
import type { CacheKeepAliveEvent } from '../adapters/models/anthropic/cache-keepalive.js';
import type { AnthropicToolSearchOptions } from '../adapters/models/anthropic/tool-search.js';
import { isTerminalRunStatus, type RunStatus } from '../contracts/state/run-state.js';
import type { Clock } from '../contracts/identity/ports.js';
import type { AnthropicModelConfig } from './model-config.js';
import { isSqlitePool } from './database-dialect.js';

/** Effort the user chose for a run (runs.effort); undefined = the configured default. */
export interface RunEffortLookup {
  (runId: string): Promise<'low' | 'medium' | 'high' | undefined>;
  /** Whether the run can still call the model; without it the prompt-cache keep-alive stays off. */
  readonly active?: (runId: string) => Promise<boolean>;
}

/** Reads runs.effort; hosts pass it to createConfiguredModelBinding so the composer's choice reaches the model. */
export function runEffortFromDatabase(pool: { query(text: string, values?: unknown[]): Promise<{ rows: readonly unknown[] }> }): RunEffortLookup {
  const parameter = isSqlitePool(pool) ? '?' : '$1';
  const effort = async (runId: string) => {
    const result = await pool.query(`SELECT effort FROM viper_engine.runs WHERE id = ${parameter}`, [runId]);
    const value = (result.rows[0] as { effort?: unknown } | undefined)?.effort;
    return value === 'low' || value === 'medium' || value === 'high' ? value : undefined;
  };
  const active = async (runId: string) => {
    const result = await pool.query(`SELECT status FROM viper_engine.runs WHERE id = ${parameter}`, [runId]);
    const status = (result.rows[0] as { status?: RunStatus } | undefined)?.status;
    return status !== undefined && !isTerminalRunStatus(status);
  };
  return Object.assign(effort, { active });
}

export const systemClock: Clock = Object.freeze({ now: () => Date.now() });

/** Pings are not model calls of the run (no ledger row), so each one is logged with what it read and wrote. */
function keepAliveOf(config: AnthropicModelConfig, runActive: RunEffortLookup['active']) {
  if (runActive === undefined || config.promptCache.keepAlivePings === 0) return {};
  return { cacheKeepAlive: { maxPings: config.promptCache.keepAlivePings, runActive,
    onPing: (event: CacheKeepAliveEvent) => { console.warn(JSON.stringify({ event: 'viper_cache_keepalive', ...event })); } } };
}

/** Composition root for the model provider; the key goes straight into the SDK client. */
export function createModelGateway(config: AnthropicModelConfig, clock: Clock = systemClock,
  runEffort?: RunEffortLookup, toolSearch?: AnthropicToolSearchOptions): AnthropicModelGateway {
  const client = new Anthropic({ apiKey: config.apiKey, maxRetries: config.maxRetries });
  return new AnthropicModelGateway({
    api: client.beta.messages, clock,
    ...(toolSearch === undefined ? {} : { toolSearch }),
    ...keepAliveOf(config, runEffort?.active),
    // Prompt-cache diagnostics, logged only for calls that wrote a large part of the request to the cache.
    onDiagnostics: event => { if (event.cacheWriteTokens > 20_000) console.warn(JSON.stringify({ event: 'viper_anthropic_cache_write', ...event })); },
    ...(runEffort === undefined ? {} : { resolveEffort: (request: { readonly runId: string }) => runEffort(request.runId) }),
    settings: { effort: config.effort, fallbacks: config.fallbacks,
      ...(config.promptCache.enabled ? { promptCache: { ttl: config.promptCache.ttl } } : {}) },
  });
}
