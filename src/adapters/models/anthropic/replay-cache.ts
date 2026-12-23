import { createHash } from 'node:crypto';
import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { AssistantMessage, Message } from '../../../contracts/messages/message.js';
import type { ModelRequest } from '../../../contracts/models/gateway.js';
import { parseJsonValue } from '../../../contracts/messages/json.js';
import { canonicalJson } from '../../../shared/fingerprints/canonical-json.js';

const REPLAY_DOMAIN = 'viper.model.anthropic.assistant_turn';
// v4: no run id (see requestDigest). Keys only live in this process's memory, so a version change only costs cache misses.
const REPLAY_VERSION = '4';
const KEY_HEADER = `viper-fingerprint\0${canonicalJson([REPLAY_DOMAIN, REPLAY_VERSION])}\0`;
const PREFIX_SEED = sha256(`${KEY_HEADER}prefix\0`);

function sha256(...parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
}

/**
 * Request fields shared by every assistant turn of one request; encoded once (tools can be large).
 * The run id is left out on purpose: the next run of a conversation starts on the previous run's exact view, and dropping
 * its thinking there changed the prefix, so every user message rewrote the prompt cache (measured 2026-12-24: 1.4M of 6.7M
 * cache-write tokens in a day). Scope, conversation, model, tools and the whole message prefix (with ids) still have to match.
 */
function requestDigest(request: ModelRequest): string {
  return sha256(KEY_HEADER, 'request\0', canonicalJson({
    scope: { actorId: request.scope.actorId, appId: request.scope.appId, tenantId: request.scope.tenantId ?? null },
    conversationId: request.conversationId, model: request.model,
    tools: request.tools, responseSchema: request.responseSchema ?? null,
  }));
}

/**
 * digest(prefix[0..i+1]) = sha256(digest(prefix[0..i]) || canonical(message i)). The previous digest has a fixed
 * length and the message is last, so the chain is unambiguous and each message is encoded and hashed exactly once.
 */
function extendPrefix(previous: string, message: Message): string {
  // Depth 2 keeps the nesting bound of the v2 key, where each message sat at `prefix[i]`.
  return sha256(previous, canonicalJson(message, 2));
}

function turnKey(request: string, prefix: string, message: Pick<AssistantMessage, 'content' | 'toolCalls'>): string {
  return sha256(KEY_HEADER, request, '\0', prefix, '\0', canonicalJson({ content: message.content, toolCalls: message.toolCalls ?? [] }));
}

/** What the engine persists of an assistant turn: content and tool calls, not provider blocks. */
export function assistantKey(request: ModelRequest, message: Pick<AssistantMessage, 'content' | 'toolCalls'>,
  prefix: readonly Message[] = request.messages): string {
  return turnKey(requestDigest(request), prefix.reduce(extendPrefix, PREFIX_SEED), message);
}

/**
 * Key builder across all assistant turns of one request in O(total message bytes + tools): the request fields are
 * hashed once and the prefix digest is extended message by message instead of rehashing every growing prefix.
 * Equal to assistantKey(request, message, request.messages.slice(0, index)) for every index.
 */
export function createAssistantKeyLookup(request: ModelRequest): (index: number, message: AssistantMessage) => string {
  const requestKey = requestDigest(request);
  const prefixes = [PREFIX_SEED];
  return (index, message) => {
    if (!Number.isSafeInteger(index) || index < 0 || index > request.messages.length) throw new RangeError('Invalid replay prefix index');
    while (prefixes.length <= index) prefixes.push(extendPrefix(prefixes.at(-1)!, request.messages[prefixes.length - 1]!));
    return turnKey(requestKey, prefixes[index]!, message);
  };
}

/**
 * Provider-opaque replay data (thinking blocks with signatures, fallback markers) keyed by the
 * normalized assistant turn. Anthropic requires prior thinking blocks to be sent back unchanged
 * within a conversation; the engine's provider-neutral history cannot hold them, so the adapter
 * keeps them here. Bounded LRU in process memory: a miss only loses earlier reasoning, which the
 * API tolerates (`drop_block`), never correctness. A durable store can implement the same shape.
 */
export class AssistantReplayCache {
  private readonly entries = new Map<string, { readonly blocks: readonly BetaContentBlock[]; readonly bytes: number }>();
  private bytes = 0;

  constructor(private readonly capacity = 1_000, private readonly maxBytes = 16_777_216) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid replay cache capacity');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid replay cache byte limit');
  }

  get size(): number { return this.entries.size; }

  remember(key: string, blocks: readonly BetaContentBlock[]): void {
    const serialized = JSON.stringify(blocks);
    const bytes = new TextEncoder().encode(serialized).byteLength;
    this.bytes -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
    if (bytes > this.maxBytes) return;
    // SDK validates the provider wire shape; JSON cloning adds deep immutability to opaque blocks.
    // SDK adds non-enumerable parsed-output helpers; preserve only actual provider JSON fields.
    const snapshot = parseJsonValue(JSON.parse(serialized)) as unknown as readonly BetaContentBlock[];
    this.entries.set(key, Object.freeze({ blocks: snapshot, bytes }));
    this.bytes += bytes;
    while (this.entries.size > this.capacity || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.bytes -= this.entries.get(oldest)?.bytes ?? 0;
      this.entries.delete(oldest);
    }
  }

  recall(key: string): readonly BetaContentBlock[] | undefined {
    const entry = this.entries.get(key);
    if (entry !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry?.blocks;
  }
}
