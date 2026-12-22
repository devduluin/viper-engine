import type { ContextBudget } from '../../contracts/context/budget.js';
import type { ContextCheckpoint, IntraTurnCompaction } from '../../contracts/context/checkpoint.js';
import type { AssistantMessage, Message } from '../../contracts/messages/message.js';
import { prefixDigest, summarizedPrefix } from './summary.js';
import type { SummarySource } from './summary.js';
import { historyTurns } from './turns.js';
import { assistantNoteBytes, MAX_RETAINED_NOTE_BYTES, unresolvedCallIds } from './assistant-retention.js';

/** Validate before recovery can resume any approved tool, including when history has pending calls. */
export function assertContextCheckpoint(input: SummarySource, previous: ContextCheckpoint, budget: ContextBudget): void {
  if (previous.conversationId !== input.conversationId || previous.runId !== input.runId || previous.coveredMessages > input.history.messages.length) throw new Error('Context checkpoint scope mismatch');
  const turns = historyTurns(input.history.messages, previous.preserveFromMessageId);
  if (turns.some(turn => turn.protected && turn.start < previous.coveredMessages)) throw new Error('Context checkpoint covers protected work');
  if (previous.coveredMessages > 0 && !turns.some(turn => turn.start === previous.coveredMessages)) throw new Error('Context checkpoint splits a turn');
  assertSummarySource(boundSource(input, previous), previous, budget);
  assertIntraTurn(input.history.messages.slice(previous.coveredMessages), previous.intraTurn ?? []);
}

/** The digest source of a checkpoint: its own run, or the run it was inherited from. */
export function boundSource<T extends SummarySource>(input: T, previous: ContextCheckpoint | undefined): T {
  return previous?.sourceRunId === undefined ? input : { ...input, sourceRunId: previous.sourceRunId };
}

function assertSummarySource(input: SummarySource, previous: ContextCheckpoint, budget: ContextBudget): void {
  const prefix = input.history.messages.slice(0, previous.coveredMessages);
  if (prefixDigest(input, prefix) !== previous.sourceDigest) throw new Error('Context checkpoint source changed');
  const excerpt = prefix.length === 0 ? '' : summarizedPrefix(input, prefix, budget.maxSummaryBytes, previous.version).excerpt;
  if (excerpt !== previous.excerpt) throw new Error('Context checkpoint excerpt changed');
}

function assertIntraTurn(history: readonly Message[], entries: readonly IntraTurnCompaction[]): void {
  if (entries.length === 0) return;
  const active = new Map(history.map(message => [message.id, message]));
  const unresolved = unresolvedCallIds(history);
  let retained = 0;
  for (const [id, mode] of entries) {
    const message = active.get(id);
    retained += assertIntraTurnEntry(message, mode, unresolved);
    if (retained > MAX_RETAINED_NOTE_BYTES) throw new Error('Invalid retained assistant notes in context checkpoint');
  }
}

function assertIntraTurnEntry(message: Message | undefined, mode: IntraTurnCompaction[1], unresolved: ReadonlySet<string>): number {
  if (message?.role === 'assistant') return assertAssistantEntry(message, mode, unresolved);
  if (message?.role === 'tool' && mode !== 'args_only_v1' && message.outcome !== 'unknown') return 0;
  throw new Error('Context checkpoint compacts a message outside eligible retained work');
}

function assertAssistantEntry(message: AssistantMessage, mode: IntraTurnCompaction[1], unresolved: ReadonlySet<string>): number {
  if (message.toolCalls?.some(call => unresolved.has(call.id))) throw new Error('Context checkpoint compacts an unresolved tool proposal');
  if (mode === 'summary') return 0;
  const bytes = assistantNoteBytes(message);
  if (mode === 'args_only_v1' && bytes > 0) return bytes;
  throw new Error('Context checkpoint compacts a message outside eligible retained work');
}
