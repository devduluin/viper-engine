import type {
  BetaContentBlock, BetaContentBlockParam, BetaImageBlockParam, BetaMessageParam, BetaMessageStreamParams, BetaTextBlockParam, BetaTool,
  BetaToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { ContentBlock } from '../../../contracts/messages/content.js';
import type { AssistantMessage, ToolResultMessage } from '../../../contracts/messages/message.js';
import type { ModelRequest, ModelToolDefinition } from '../../../contracts/models/gateway.js';
import type { AssistantReplayCache } from './replay-cache.js';
import { createAssistantKeyLookup } from './replay-cache.js';
import { anchorHistory, cachedPrefix } from './prompt-cache.js';
import type { PromptCacheSettings } from './prompt-cache.js';
import type { NativeSearchPlan } from './tool-search.js';
import { NATIVE_TOOL_SEARCH, SEARCH_GUIDANCE } from './tool-search.js';
import { validSearchHistory } from './tool-search-pairs.js';
import { hasNativeSearch } from './tool-search-replay.js';

export type AnthropicEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface AnthropicRequestSettings {
  readonly effort: AnthropicEffort;
  /** Server-side refusal fallback (`fallbacks: "default"`), on by default. */
  readonly fallbacks: boolean;
  /** X02 prompt caching; absent = off (default until the paired live evaluation passes). */
  readonly promptCache?: PromptCacheSettings;
}

const BINDING_BETA = 'thinking-binding-controls-2026-08-01';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** Models documented to accept server-side `fallbacks: "default"`; others never receive it. */
export const FALLBACK_MODELS: ReadonlySet<string> = new Set([
  'claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5',
]);
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;
type ImageType = (typeof IMAGE_TYPES)[number];

function imageType(value: string): ImageType {
  const found = IMAGE_TYPES.find(type => type === value);
  if (found === undefined) throw new Error(`Unsupported image media type for this provider: ${value}`);
  return found;
}

function image(block: Extract<ContentBlock, { type: 'image' }>): BetaImageBlockParam {
  const { source } = block;
  return source.kind === 'inline'
    ? { type: 'image', source: { type: 'base64', media_type: imageType(source.mediaType), data: source.data } }
    : { type: 'image', source: { type: 'url', url: source.uri } };
}

/** Engine content → provider blocks. JSON is sent as its canonical text; audio is not offered. */
function contentBlock(block: ContentBlock): BetaTextBlockParam | BetaImageBlockParam {
  switch (block.type) {
    case 'text': return { type: 'text', text: block.text };
    case 'json': return { type: 'text', text: JSON.stringify(block.data) };
    case 'image': return image(block);
    case 'audio': throw new Error('Audio content is not supported by this provider');
  }
}

function assistantParam(message: AssistantMessage, replay?: readonly BetaContentBlock[]): BetaMessageParam {
  if (replay !== undefined) return { role: 'assistant', content: [...replay] };
  const content: BetaContentBlockParam[] = message.content.map(contentBlock);
  for (const call of message.toolCalls ?? []) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments });
  return { role: 'assistant', content };
}

function assistantReplay(message: AssistantMessage, cached: readonly BetaContentBlock[] | undefined, native?: NativeSearchPlan) {
  const safe = cached !== undefined && !hasNativeSearch(cached) ? cached : undefined;
  return native?.replay.get(message.id) ?? safe;
}

function toolResult(message: ToolResultMessage): BetaToolResultBlockParam {
  const content = message.content.map(contentBlock);
  return {
    type: 'tool_result', tool_use_id: message.toolCallId, is_error: message.outcome !== 'success',
    ...(content.length === 0 ? {} : { content }),
  };
}

function appendToolMessage(out: BetaMessageParam[], message: ToolResultMessage, native?: NativeSearchPlan): void {
  const last = out.at(-1);
  const result = toolResult(message);
  const refs = native?.localResults.get(message.toolCallId);
  if (refs !== undefined) result.content = [...refs];
  if (last?.role === 'user' && Array.isArray(last.content) && last.content.every(block => block.type === 'tool_result')) {
    last.content.push(result);
  } else {
    out.push({ role: 'user', content: [result] });
  }
}

/**
 * Leading system messages become the top-level system prompt. All results of one assistant turn
 * go back in a single user message, which keeps parallel tool use working.
 */
export function toMessages(request: ModelRequest, cache: AssistantReplayCache, native?: NativeSearchPlan): { system: string[]; messages: BetaMessageParam[] } {
  const keyFor = cache.size > 0 ? createAssistantKeyLookup(request) : undefined;
  const system: string[] = [];
  const out: BetaMessageParam[] = [];
  for (const [index, message] of request.messages.entries()) {
    if (message.role === 'system') {
      if (out.length > 0) throw new Error('System messages are only supported before the conversation');
      system.push(...message.content.map(block => (block.type === 'text' ? block.text : JSON.stringify(block))));
    } else if (message.role === 'assistant') {
      const key = keyFor?.(index, message);
      out.push(assistantParam(message, assistantReplay(message, key === undefined ? undefined : cache.recall(key), native)));
    } else if (message.role === 'tool') {
      appendToolMessage(out, message, native);
    } else {
      out.push({ role: 'user', content: message.content.map(contentBlock) });
    }
  }
  return { system, messages: out };
}

function tool(definition: ModelToolDefinition): BetaTool {
  if (definition.inputSchema['type'] !== 'object') throw new Error(`Tool ${definition.name} needs an object input schema`);
  return {
    name: definition.name, input_schema: { ...definition.inputSchema, type: 'object' },
    ...(definition.description === undefined ? {} : { description: definition.description }),
  };
}

function fallbackFields(model: string, settings: AnthropicRequestSettings) {
  return settings.fallbacks && FALLBACK_MODELS.has(model)
    ? { betas: [BINDING_BETA, FALLBACK_BETA], fallbacks: 'default' as const }
    : { betas: [BINDING_BETA] };
}

/**
 * Adaptive thinking (always on for current models) with `drop_block`: a thinking block whose
 * conversation check fails is dropped by the API instead of failing the turn.
 */
export function toAnthropicParams(
  request: ModelRequest, settings: AnthropicRequestSettings, cache: AssistantReplayCache, native?: NativeSearchPlan,
): BetaMessageStreamParams {
  let { system, messages } = toMessages(request, cache, native);
  if (native !== undefined && !validSearchHistory(messages)) {
    // Rebuild with ordinary tool results and eager definitions if the assembled wire history is inconsistent.
    native = undefined;
    ({ system, messages } = toMessages(request, cache));
  }
  const prefix = modelPrefix(request, system, settings.promptCache, native);
  return {
    model: request.model, max_tokens: request.maxOutputTokens, messages: anchorHistory(messages, settings.promptCache),
    ...prefix,
    thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
    output_config: {
      effort: settings.effort,
      ...(request.responseSchema === undefined ? {} : { format: { type: 'json_schema', schema: { ...request.responseSchema } } }),
    },
    ...fallbackFields(request.model, settings),
  };
}

function modelPrefix(request: ModelRequest, system: readonly string[], cache: PromptCacheSettings | undefined, native?: NativeSearchPlan) {
  const tools = request.tools.map(tool);
  if (native === undefined) return cachedPrefix(system, tools, cache, request.stableToolCount);
  const catalog = [NATIVE_TOOL_SEARCH, ...tools.map(item => native.deferred.has(item.name) ? { ...item, defer_loading: true } : item)];
  const stable = catalog.reduce((count, item, index) => item.defer_loading === true ? count : index + 1, 0);
  return cachedPrefix([...system, SEARCH_GUIDANCE], catalog, cache, stable);
}
