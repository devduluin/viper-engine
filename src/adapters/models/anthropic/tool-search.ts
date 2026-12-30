import type { BetaContentBlock, BetaToolReferenceBlockParam, BetaToolSearchToolRegex20251119 } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { TOOL_SEARCH_NAME } from '../../../contracts/discovery/state.js';
import type { AssistantMessage, ToolResultMessage } from '../../../contracts/messages/message.js';
import { parseJsonObject } from '../../../contracts/messages/json.js';
import type { ModelRequest } from '../../../contracts/models/gateway.js';
import { discardIncompleteSearchReplays } from './tool-search-pairs.js';
import type { AnthropicToolSearchReplay } from './tool-search-replay.js';
import { liveReferences, turnReplayKey, usableSearchReplay } from './tool-search-replay.js';

export interface AnthropicToolSearchOptions {
  readonly eagerNames: readonly string[];
  readonly replay: AnthropicToolSearchReplay;
}

export const NATIVE_TOOL_SEARCH: BetaToolSearchToolRegex20251119 = {
  type: 'tool_search_tool_regex_20251119', name: 'tool_search_tool_regex',
};
const NATIVE_SEARCH_MODELS: ReadonlySet<string> = new Set(['claude-sonnet-5-5', 'claude-haiku-5-5']);
export const SEARCH_GUIDANCE = "For specialized tools, try native regex Tool Search before a generic tool. Use short English capability terms or tool names in any language. If it misses, use viper__search_tools with equivalent terms.";

export interface NativeSearchPlan {
  readonly deferred: ReadonlySet<string>;
  readonly replay: ReadonlyMap<string, readonly BetaContentBlock[]>;
  readonly localResults: ReadonlyMap<string, readonly BetaToolReferenceBlockParam[]>;
}

export function nativeSearchEligible(request: ModelRequest) {
  return NATIVE_SEARCH_MODELS.has(request.model) && request.tools.length >= 30 &&
    request.tools.some(tool => tool.name === TOOL_SEARCH_NAME) &&
    !request.tools.some(tool => tool.name === NATIVE_TOOL_SEARCH.name);
}

function resultReferences(message: ToolResultMessage, deferred: ReadonlySet<string>): readonly BetaToolReferenceBlockParam[] {
  const block = message.content[0];
  if (block?.type !== 'text' || message.outcome !== 'success' || block.text.length > 8192) return [];
  try {
    const output = parseJsonObject(JSON.parse(block.text));
    if (output['code'] !== 'ok' || !Array.isArray(output['matches'])) return [];
    const names = output['matches'].map(item => parseJsonObject(item)['name']).filter((name): name is string =>
      typeof name === 'string' && deferred.has(name));
    return [...new Set(names)].slice(0, 3).map(tool_name => ({ type: 'tool_reference', tool_name }));
  } catch { return []; }
}

function localSearches(request: ModelRequest, deferred: ReadonlySet<string>) {
  const ids = new Set<string>();
  const local = new Map<string, readonly BetaToolReferenceBlockParam[]>();
  for (const message of request.messages) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) if (call.name === TOOL_SEARCH_NAME) ids.add(call.id);
    }
    if (message.role === 'tool' && ids.has(message.toolCallId)) {
      const refs = resultReferences(message, deferred);
      if (refs.length > 0) local.set(message.toolCallId, refs);
    }
  }
  return local;
}

function recoverDefinitions(request: ModelRequest, deferred: ReadonlySet<string>, replay: NativeSearchPlan['replay'],
  local: NativeSearchPlan['localResults']) {
  const rescue = new Set<string>(), loaded = new Set<string>();
  for (const message of request.messages) {
    if (message.role === 'tool') {
      for (const item of local.get(message.toolCallId) ?? []) loaded.add(item.tool_name);
    } else if (message.role === 'assistant') {
      for (const name of liveReferences(replay.get(message.id) ?? [])) loaded.add(name);
      for (const name of missingDefinitions(message, deferred, loaded)) rescue.add(name);
    }
  }
  return rescue;
}

function missingDefinitions(message: AssistantMessage, deferred: ReadonlySet<string>, loaded: ReadonlySet<string>) {
  return (message.toolCalls ?? []).map(call => call.name).filter(name => deferred.has(name) && !loaded.has(name));
}

function pendingSearchTurn(request: ModelRequest): string | undefined {
  if (request.messages.at(-1)?.role !== 'tool') return undefined;
  for (let index = request.messages.length - 2; index >= 0; index--) {
    const turn = request.messages[index];
    if (turn?.role === 'assistant') return turn.id;
    if (turn?.role !== 'tool') return undefined;
  }
  return undefined;
}

export async function planNativeSearch(request: ModelRequest, options: AnthropicToolSearchOptions | undefined): Promise<NativeSearchPlan | undefined> {
  if (options === undefined || !nativeSearchEligible(request)) return undefined;
  const visible = new Set(request.tools.map(tool => tool.name));
  const eager = new Set([TOOL_SEARCH_NAME, ...options.eagerNames]);
  const deferred = new Set([...visible].filter(name => !eager.has(name)));
  const recent = request.messages.filter((message): message is AssistantMessage => message.role === 'assistant' && !!message.toolCalls?.length).slice(-32);
  const keyed = recent.flatMap(message => {
    const key = turnReplayKey(request, message);
    return key === undefined ? [] : [{ message, key }];
  });
  const stored = keyed.length === 0 ? new Map<string, unknown>() : await options.replay.loadMany(keyed.map(item => item.key)).catch(() => undefined);
  if (stored === undefined) return undefined;
  const replay = new Map<string, readonly BetaContentBlock[]>();
  for (const item of keyed) {
    const blocks = usableSearchReplay(stored.get(item.key), item.message, visible);
    if (blocks !== undefined) replay.set(item.message.id, blocks);
  }
  discardIncompleteSearchReplays(replay, pendingSearchTurn(request));
  const localResults = localSearches(request, deferred);
  const rescue = recoverDefinitions(request, deferred, replay, localResults);
  if (rescue.size > 8) return undefined;
  for (const name of rescue) deferred.delete(name);
  return { deferred, replay, localResults: rescue.size === 0 ? localResults : localSearches(request, deferred) };
}
