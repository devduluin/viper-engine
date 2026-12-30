import type { BetaToolReferenceBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { TOOL_SEARCH_NAME } from '../../../contracts/discovery/state.js';
import { parseJsonObject } from '../../../contracts/messages/json.js';
import type { Message, ToolResultMessage } from '../../../contracts/messages/message.js';
import type { ModelRequest } from '../../../contracts/models/gateway.js';

export interface DeferredTools {
  /** Sent with `defer_loading`: the provider keeps them out of the cached prefix. */
  readonly names: ReadonlySet<string>;
  /** Search result (by tool call ID) → the definitions it loads, in place of its text. */
  readonly references: ReadonlyMap<string, readonly BetaToolReferenceBlockParam[]>;
}

/**
 * Tools found by viper__search_tools, loaded where the search happened (custom tool search with `tool_reference`).
 * Appending their schemas to `tools` changed the first bytes of the request, so every search threw away the whole
 * prompt cache: measured in production 2026-12-29, 36 of 85 follow-up calls read nothing from the cache.
 * A tool without a search result in this history (loaded by a direct call) stays an ordinary definition: a deferred
 * tool nobody references would be invisible to the model.
 */
export function deferredTools(request: ModelRequest): DeferredTools {
  const loadable = new Set(request.tools.filter(tool => tool.onDemand === true).map(tool => tool.name));
  const names = new Set<string>();
  const references = new Map<string, readonly BetaToolReferenceBlockParam[]>();
  if (loadable.size === 0) return { names, references };
  for (const message of searchResults(request.messages)) {
    const found = matchedNames(message).filter(name => loadable.has(name) && !names.has(name));
    if (found.length === 0) continue;
    for (const name of found) names.add(name);
    references.set(message.toolCallId, found.map(tool_name => ({ type: 'tool_reference', tool_name })));
  }
  return { names, references };
}

function searchResults(messages: readonly Message[]): readonly ToolResultMessage[] {
  const searches = new Set(messages.flatMap(message => (message.role === 'assistant' ? message.toolCalls ?? [] : [])
    .filter(call => call.name === TOOL_SEARCH_NAME).map(call => call.id)));
  return messages.filter((message): message is ToolResultMessage => message.role === 'tool' && searches.has(message.toolCallId));
}

function matchedNames(message: ToolResultMessage): readonly string[] {
  const block = message.content[0];
  if (message.outcome !== 'success' || block?.type !== 'text') return [];
  try {
    const matches = parseJsonObject(JSON.parse(block.text))['matches'];
    const names = Array.isArray(matches) ? matches.map(item => parseJsonObject(item)['name']) : [];
    return [...new Set(names.filter((name): name is string => typeof name === 'string'))];
  } catch { return []; }
}
