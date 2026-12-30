import type { BetaContentBlock, BetaContentBlockParam, BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';

type ReplayBlock = BetaContentBlock | BetaContentBlockParam;

/** A server call can still be pending while the client returns the latest batch of tool results. */
function invalidTurns<T>(turns: Iterable<readonly [T, readonly ReplayBlock[]]>, pendingTurn: T | undefined): Set<T> {
  const invalid = new Set<T>();
  const issued = new Set<string>();
  const open = new Map<string, T>();
  for (const [turn, blocks] of turns) {
    for (const block of blocks) {
      if (block.type === 'server_tool_use') {
        if (issued.has(block.id)) invalid.add(turn);
        else open.set(block.id, turn);
        issued.add(block.id);
      } else if (block.type === 'tool_search_tool_result' && !open.delete(block.tool_use_id)) {
        invalid.add(turn);
      }
    }
  }
  for (const turn of open.values()) if (turn !== pendingTurn) invalid.add(turn);
  return invalid;
}

/** Dropping a turn can invalidate a later partner, so check again until the bounded replay set stabilizes. */
export function discardIncompleteSearchReplays(replay: Map<string, readonly BetaContentBlock[]>, pendingTurn?: string): void {
  for (;;) {
    const invalid = invalidTurns(replay, pendingTurn);
    if (invalid.size === 0) return;
    for (const turn of invalid) replay.delete(turn);
  }
}

function isClientResults(message: BetaMessageParam): boolean {
  return message.role === 'user' && Array.isArray(message.content) && message.content.length > 0 &&
    message.content.every(block => block.type === 'tool_result');
}

export function validSearchHistory(messages: readonly BetaMessageParam[]): boolean {
  const last = messages.at(-1);
  const pending = last !== undefined && isClientResults(last) ? messages.length - 2 : undefined;
  const turns = messages.flatMap((message, index) => message.role === 'assistant' && Array.isArray(message.content)
    ? [[index, message.content] as const] : []);
  return invalidTurns(turns, pending).size === 0;
}
