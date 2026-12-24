import type { Clock } from '../contracts/identity/ports.js';
import type { ModelGateway } from '../contracts/models/gateway.js';
import { parseModelConfig } from './model-config.js';
import type { AnthropicModelConfig } from './model-config.js';
import { createModelGateway, type RunEffortLookup } from './model.js';
import { createOpenAIModelGateway, parseOpenAIModelConfig } from './openai-model.js';
import { processDeltas } from '../application/streaming/delta-bus.js';
import { withDeltaPublishing } from './streaming-model.js';
import type { OpenAIModelConfig } from './openai-model.js';
import type { AnthropicToolSearchOptions } from '../adapters/models/anthropic/tool-search.js';
import type { CompactToolsOptions } from '../adapters/models/openai/compact-tools.js';
export type { CompactToolsOptions } from '../adapters/models/openai/compact-tools.js';
export type { AnthropicToolSearchOptions } from '../adapters/models/anthropic/tool-search.js';
export type { AnthropicToolSearchReplay } from '../adapters/models/anthropic/tool-search-replay.js';

export interface EngineModel {
  readonly provider: string;
  readonly model: string;
  readonly gateway: ModelGateway;
}

export type ConfiguredModel = AnthropicModelConfig | OpenAIModelConfig;

/** Explicit environment map only; this module never loads .env or chooses a new provider/model. */
export function parseConfiguredModelConfig(env: Readonly<Record<string, string | undefined>>): ConfiguredModel {
  const provider = env['VIPER_MODEL_PROVIDER']?.trim() || 'anthropic';
  if (provider === 'anthropic') return parseModelConfig(env);
  if (provider === 'openai') return parseOpenAIModelConfig(env);
  throw new Error('Unsupported model provider');
}

/** Resolve each run's effort for adapters that support it. */
export function createConfiguredModelBinding(config: ConfiguredModel, clock: Clock, runEffort?: RunEffortLookup,
  toolSearch?: AnthropicToolSearchOptions, compactTools?: CompactToolsOptions): EngineModel {
  const gateway = config.provider === 'anthropic' ? createModelGateway(config, clock, runEffort, toolSearch) : createOpenAIModelGateway(config, clock, runEffort, compactTools);
  // Live answer text for the SSE stream of the same process (message.delta); never changes run results.
  return Object.freeze({ provider: config.provider, model: config.model, gateway: withDeltaPublishing(gateway, processDeltas, clock) });
}
