import type { ContextBudget } from '../../contracts/context/budget.js';
import type { Message } from '../../contracts/messages/message.js';
import { estimateHistoryTokens } from './estimate.js';
import { historyTurns } from './turns.js';

/** Keep complete recent turns and never cross an unresolved tool outcome or the active request. */
export function inheritedHistoryCut(messages: readonly Message[], anchor: string, budget: ContextBudget): number {
  const target = budget.inheritedHistoryTokens;
  if (target === undefined) return 0;
  const turns = historyTurns(messages, anchor);
  const anchorIndex = messages.findIndex(message => message.id === anchor);
  const activeTurn = turns.findIndex(turn => turn.end > anchorIndex);
  const keepFrom = Math.min(turns.findIndex(turn => turn.protected), Math.max(0, turns.length - budget.recentTurns));
  if (keepFrom <= 0) return 0;
  let cut = keepFrom;
  let tokens = estimateHistoryTokens(messages.slice(turns[keepFrom]!.start, turns[activeTurn]!.start));
  while (cut > 0) {
    const turn = turns[cut - 1]!;
    tokens += estimateHistoryTokens(messages.slice(turn.start, turn.end));
    if (tokens > target) break;
    cut--;
  }
  return turns[cut]!.start;
}
