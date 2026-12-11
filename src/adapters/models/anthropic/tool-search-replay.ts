import { createHash } from 'node:crypto';
import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { AssistantMessage } from '../../../contracts/messages/message.js';
import type { JsonObject } from '../../../contracts/messages/json.js';
import { parseJsonObject } from '../../../contracts/messages/json.js';
import type { ModelRequest } from '../../../contracts/models/gateway.js';
import { canonicalJson } from '../../../shared/fingerprints/canonical-json.js';

export interface AnthropicToolSearchReplay {
  loadMany(keys: readonly string[]): Promise<ReadonlyMap<string, unknown>>;
  save(key: string, blocks: readonly JsonObject[]): Promise<void>;
}

export const SEARCH_REPLAY_BYTES = 65_536;
const MAX_BLOCKS = 40;
const allowedTypes = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'server_tool_use', 'tool_search_tool_result']);

export function turnReplayKey(request: ModelRequest, message: Pick<AssistantMessage, 'toolCalls'>): string | undefined {
  const calls = message.toolCalls;
  if (calls === undefined || calls.length < 1 || calls.length > 16) return undefined;
  const scope = request.scope;
  return createHash('sha256').update(canonicalJson(['anthropic-tool-search-v1', scope.appId, scope.tenantId ?? null,
    scope.actorId, request.conversationId, request.model, calls.map(call => [call.id, call.name])])).digest('hex');
}

export function hasNativeSearch(blocks: readonly BetaContentBlock[]): boolean {
  return blocks.some(block => block.type === 'tool_search_tool_result' || block.type === 'server_tool_use');
}

function references(block: BetaContentBlock): readonly string[] {
  if (block.type !== 'tool_search_tool_result' || block.content.type !== 'tool_search_tool_search_result') return [];
  return block.content.tool_references.map(ref => ref.tool_name);
}

export function liveReferences(blocks: readonly BetaContentBlock[]): readonly string[] {
  return blocks.flatMap(references);
}

function matchesTurn(blocks: readonly BetaContentBlock[], assistant: AssistantMessage) {
  const calls = blocks.flatMap(block => block.type === 'tool_use' ? [{ id: block.id, name: block.name, arguments: block.input }] : []);
  const text = blocks.flatMap(block => block.type === 'text' ? [{ type: 'text', text: block.text }] : []);
  return canonicalJson(calls) === canonicalJson(assistant.toolCalls ?? []) && canonicalJson(text) === canonicalJson(assistant.content);
}

function allowedReferences(blocks: readonly BetaContentBlock[], assistant: AssistantMessage, visible: ReadonlySet<string>) {
  const names = [...(assistant.toolCalls ?? []).map(call => call.name), ...liveReferences(blocks)];
  return names.every(name => visible.has(name));
}

export function usableSearchReplay(value: unknown, assistant: AssistantMessage, visible: ReadonlySet<string>): readonly BetaContentBlock[] | undefined {
  try {
    if (!Array.isArray(value) || value.length > MAX_BLOCKS || Buffer.byteLength(JSON.stringify(value)) > SEARCH_REPLAY_BYTES) return undefined;
    const blocks = value.map(parseJsonObject) as unknown as readonly BetaContentBlock[];
    if (!blocks.every(block => allowedTypes.has(block.type)) || !hasNativeSearch(blocks) || !matchesTurn(blocks, assistant)) return undefined;
    return allowedReferences(blocks, assistant, visible) ? blocks : undefined;
  } catch { return undefined; }
}

export async function saveSearchReplay(replay: AnthropicToolSearchReplay, request: ModelRequest,
  assistant: Pick<AssistantMessage, 'toolCalls'>, blocks: readonly BetaContentBlock[]): Promise<void> {
  try {
    if (!hasNativeSearch(blocks) || blocks.length > MAX_BLOCKS) return;
    const wire = JSON.stringify(blocks);
    if (Buffer.byteLength(wire) > SEARCH_REPLAY_BYTES) return;
    const key = turnReplayKey(request, assistant);
    // Streaming SDK blocks can carry hidden parse helpers. Persist provider wire fields only.
    if (key !== undefined) await replay.save(key, (JSON.parse(wire) as unknown[]).map(parseJsonObject));
  } catch { /* A missing replay will make previously used definitions eager. */ }
}
