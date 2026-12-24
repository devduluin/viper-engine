import { createHash } from 'node:crypto';
import type { AssistantMessage } from '../../../contracts/messages/message.js';
import type { ModelRequest } from '../../../contracts/models/gateway.js';
import { canonicalJson } from '../../../shared/fingerprints/canonical-json.js';

type Turn = Pick<AssistantMessage, 'toolCalls'>;

/** Scope and conversation are part of the key, so reasoning can never reach another user or conversation. */
function turnKey(request: ModelRequest, turn: Turn): string {
  return createHash('sha256').update(canonicalJson({
    scope: { actorId: request.scope.actorId, appId: request.scope.appId, tenantId: request.scope.tenantId ?? null },
    conversationId: request.conversationId, model: request.model, toolCalls: (turn.toolCalls ?? []).map(call => ({ id: call.id, name: call.name, arguments: call.arguments })),
  })).digest('hex');
}

/**
 * Reasoning text of assistant turns that called tools. Compatible reasoning endpoints expect it back as `reasoning_content`;
 * without it the model restarts its reasoning at every tool step. The provider-neutral history does not hold it, so the
 * adapter keeps it here: a bounded LRU in process memory, where a miss only loses earlier reasoning, never correctness.
 */
export class ReasoningReplayCache {
  private readonly entries = new Map<string, string>();
  private characters = 0;

  constructor(private readonly capacity = 1_000, private readonly maxCharacters = 8_388_608) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid reasoning replay capacity');
    if (!Number.isSafeInteger(maxCharacters) || maxCharacters < 1) throw new RangeError('Invalid reasoning replay size limit');
  }

  get size(): number { return this.entries.size; }

  remember(request: ModelRequest, turn: Turn, reasoning: string): void {
    if ((turn.toolCalls ?? []).length === 0 || reasoning.length === 0 || reasoning.length > this.maxCharacters) return;
    const key = turnKey(request, turn);
    this.drop(key);
    this.entries.set(key, reasoning);
    this.characters += reasoning.length;
    while (this.entries.size > this.capacity || this.characters > this.maxCharacters) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
  }

  recall(request: ModelRequest, turn: Turn): string | undefined {
    if ((turn.toolCalls ?? []).length === 0) return undefined;
    const key = turnKey(request, turn);
    const reasoning = this.entries.get(key);
    if (reasoning !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, reasoning);
    }
    return reasoning;
  }

  private drop(key: string): void {
    this.characters -= this.entries.get(key)?.length ?? 0;
    this.entries.delete(key);
  }
}
