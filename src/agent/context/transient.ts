import type { Message } from '../../contracts/messages/message.js';
import type { DiscoveryExchange } from '../../contracts/discovery/state.js';
import { assertMessageHistory } from '../../contracts/messages/history.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';

/** Projection only: discovery exchanges never become canonical history, facts, grants or MCP calls. */
export function withDiscoveryExchanges(messages: readonly Message[], exchanges: readonly DiscoveryExchange[] = []): readonly Message[] {
  if (exchanges.length === 0) {
    const projected = Object.freeze([...messages]);
    assertMessageHistory(projected, { allowPendingToolCalls: false });
    return projected;
  }
  const byAfter = new Map<string, Message[]>();
  for (const item of exchanges) {
    const bucket = byAfter.get(item.afterMessageId) ?? [];
    bucket.push(parseMessage(item.assistant), parseMessage(item.result));
    byAfter.set(item.afterMessageId, bucket);
  }
  // Preserve caller message references so WeakMap-tracked intra-turn compactions survive summary/cut boundaries.
  const projected = Object.freeze(messages.flatMap(message => [message, ...(byAfter.get(message.id) ?? [])]));
  assertMessageHistory(projected, { allowPendingToolCalls: false });
  return projected;
}
