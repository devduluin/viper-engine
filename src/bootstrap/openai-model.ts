import OpenAI from 'openai';
import { OpenAIModelGateway } from '../adapters/models/openai/gateway.js';
import type { CompactToolsOptions } from '../adapters/models/openai/compact-tools.js';
import type { OpenAIReasoningEffort, OpenAIRequestSettings } from '../adapters/models/openai/to-request.js';
import type { Clock } from '../contracts/identity/ports.js';
import type { RunEffortLookup } from './model.js';

type Environment = Readonly<Record<string, string | undefined>>;

const EFFORTS: readonly OpenAIReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export interface OpenAIModelConfig {
  readonly provider: 'openai';
  /** Never logged or echoed; read only from the environment. */
  readonly apiKey: string;
  readonly model: string;
  readonly reasoningEffort?: OpenAIReasoningEffort;
  /** Optional compatible endpoint; https required except loopback. */
  readonly baseUrl?: string;
  readonly maxRetries: number;
  readonly compatibility?: 'qwen' | 'ollama';
}

export function qwenFlashThinking(effort: 'low' | 'medium' | 'high') {
  return effort === 'low' ? { enabled: false } : { enabled: true, budget: effort === 'medium' ? 1024 : 4096 };
}

/** GLM on DashScope accepts only low, high and max (a 400 otherwise): medium keeps the provider default there. */
function dashscopeEffort(model: string, effort: 'low' | 'medium' | 'high'): Pick<OpenAIRequestSettings, 'reasoningEffort'> {
  return effort === 'medium' && model.startsWith('glm-') ? {} : { reasoningEffort: effort };
}

function required(env: Environment, key: string): string {
  const value = env[key]?.trim();
  if (value === undefined || value.length === 0) throw new Error(`${key} is required for the openai provider`);
  return value;
}

function baseUrlOf(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const url = new URL(raw.trim());
  if (url.username !== '' || url.password !== '' || url.hash !== '') throw new Error('OPENAI_BASE_URL must not embed credentials or fragments');
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('OPENAI_BASE_URL must use https');
  return url.toString();
}

function effortOf(raw: string | undefined): OpenAIReasoningEffort | undefined {
  const value = raw?.trim();
  if (value === undefined || value === '') return undefined;
  const found = EFFORTS.find(effort => effort === value);
  if (found === undefined) throw new Error(`VIPER_OPENAI_REASONING_EFFORT must be one of ${EFFORTS.join(', ')}`);
  return found;
}

/**
 * OPENAI_API_KEY, VIPER_OPENAI_MODEL (required: no guessed default), VIPER_OPENAI_REASONING_EFFORT
 * (optional), OPENAI_BASE_URL (optional), VIPER_MODEL_MAX_RETRIES (default 0).
 */
export function parseOpenAIModelConfig(env: Environment): OpenAIModelConfig {
  const model = required(env, 'VIPER_OPENAI_MODEL');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)) throw new Error('Invalid VIPER_OPENAI_MODEL');
  const reasoningEffort = effortOf(env['VIPER_OPENAI_REASONING_EFFORT']);
  const retries = env['VIPER_MODEL_MAX_RETRIES']?.trim() || '0';
  if (!/^\d$/.test(retries)) throw new Error('VIPER_MODEL_MAX_RETRIES must be 0-9');
  const baseUrl = baseUrlOf(env['OPENAI_BASE_URL']);
  return Object.freeze({
    provider: 'openai', apiKey: required(env, 'OPENAI_API_KEY'), model, maxRetries: Number(retries),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }), ...(baseUrl === undefined ? {} : { baseUrl }),
  });
}

export function createOpenAIModelGateway(config: OpenAIModelConfig, clock: Clock, runEffort?: RunEffortLookup,
  compactTools?: CompactToolsOptions): OpenAIModelGateway {
  const client = new OpenAI({
    apiKey: config.apiKey, maxRetries: config.maxRetries, ...(config.baseUrl === undefined ? {} : { baseURL: config.baseUrl }),
  });
  const qwenFlash = config.model === 'qwen3.7-flash' && config.baseUrl !== undefined
    && new URL(config.baseUrl).hostname === 'dashscope-intl.aliyuncs.com';
  const settings = qwenFlash ? { ...requestSettings(config), tokenParameter: 'max_tokens' as const } : requestSettings(config);
  return new OpenAIModelGateway({
    api: client.chat.completions, clock,
    settings, ...(compactTools === undefined ? {} : { compactTools }),
    ...((qwenFlash || config.compatibility === 'qwen') && runEffort !== undefined ? { resolveSettings: async (request: { readonly runId: string }) => {
      // Same as the Anthropic gateway: a failed effort lookup falls back to the configured settings.
      const effort = await runEffort(request.runId).catch(() => undefined);
      if (effort === undefined) return settings;
      // qwen3.7-flash takes a thinking budget; other DashScope chat models take the standard effort field.
      return qwenFlash ? { ...settings, thinking: qwenFlashThinking(effort) } : { ...settings, ...dashscopeEffort(config.model, effort) };
    } } : {}),
  });
}

function isGeminiEndpoint(baseUrl: string | undefined): boolean {
  if (baseUrl === undefined) return false;
  try {
    return new URL(baseUrl).hostname === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

function requestSettings(config: OpenAIModelConfig): OpenAIRequestSettings {
  if (config.compatibility === 'qwen') return { tokenParameter: 'max_tokens', structuredOutput: false, replayReasoning: true } as const;
  if (config.compatibility === 'ollama') return { tokenParameter: 'max_tokens' } as const;
  return {
    ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
    ...(isGeminiEndpoint(config.baseUrl) ? { thoughtSignatureFallback: 'skip_thought_signature_validator' } : {}),
  };
}
