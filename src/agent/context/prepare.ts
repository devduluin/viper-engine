import type { ContextBudget } from '../../contracts/context/budget.js';
import { resolveContextBudget } from '../../contracts/context/budget.js';
import type { ContextCheckpoint } from '../../contracts/context/checkpoint.js';
import type { Message, ContextMessage } from '../../contracts/messages/message.js';
import type { MessageId } from '../../contracts/identity/ids.js';
import type { ModelCapabilities, ModelRequest } from '../../contracts/models/gateway.js';
import { BudgetExceeded } from '../policies/limits.js';
import { assembleContext } from './assemble.js';
import type { ContextInput } from './assemble.js';
import { estimateContextText } from './estimate.js';
import { historyTurns } from './turns.js';
import { prefixDigest, summarizedPrefix } from './summary.js';
import { assertContextCheckpoint } from './checkpoint.js';
import { assertMessageHistory } from '../../contracts/messages/history.js';
import { withDiscoveryExchanges } from './transient.js';
import { measuredBytes, projectMedia } from './media.js';
import { compactIntraTurn } from './intra-turn.js';

interface Selection { readonly request: ModelRequest; readonly covered: number; readonly digest: string; readonly excerpt: string }
type ProjectObservations = (messages: readonly Message[]) => readonly Message[];
const bytes = measuredBytes;
function fits(request: ModelRequest, budget: ContextBudget): boolean {
  return bytes(request) <= budget.maxInputBytes && estimateContextText(request).tokens + request.maxOutputTokens + budget.framingReserveTokens <= budget.windowTokens;
}
function anchor(input: ContextInput, previous?: ContextCheckpoint, start?: MessageId): MessageId {
  const lastUser = [...input.history.messages].reverse().find((message): message is ContextMessage => message.role === 'user');
  const id = start ?? previous?.preserveFromMessageId ?? lastUser?.id ?? input.history.messages[0]?.id;
  if (id === undefined) throw new Error('Context history is empty');
  if (!input.history.messages.some(message => message.id === id)) throw new Error('Context anchor missing from history'); return id;
}
function candidate(input: ContextInput, full: ModelRequest, covered: number, budget: ContextBudget): Selection {
  const prefix = input.history.messages.slice(0, covered);
  const summary = summarizedPrefix(input, prefix, budget.maxSummaryBytes, 2);
  const instructions = (input.instructions?.length ?? 0) + (input.evidence?.length ?? 0);
  const messages: readonly Message[] = withDiscoveryExchanges([...full.messages.slice(0, instructions), summary.message,
    ...input.history.messages.slice(covered)], input.discoveryExchanges);
  assertMessageHistory(messages, { allowPendingToolCalls: false });
  return { request: { ...full, messages }, covered, digest: summary.digest, excerpt: summary.excerpt };
}
function select(input: ContextInput, full: ModelRequest, preserve: MessageId, budget: ContextBudget, candidateFits: typeof fits): Selection {
  if (candidateFits(full, budget)) return { request: full, covered: 0, digest: prefixDigest(input, []), excerpt: '' };
  const turns = historyTurns(input.history.messages, preserve);
  const protectedIndex = turns.findIndex(turn => turn.protected);
  const maximum = Math.min(protectedIndex, Math.max(0, turns.length - budget.recentTurns));
  const protectedStart = turns[protectedIndex]?.start ?? input.history.messages.length;
  const protectedIds = new Set(input.history.messages.slice(protectedStart).map(message => message.id));
  if (maximum < 1) {
    const compacted = compactIntraTurn(full, protectedIds, budget, candidateFits);
    if (compacted !== undefined) return { request: compacted, covered: 0, digest: prefixDigest(input, []), excerpt: '' };
    throw new BudgetExceeded('context_input_limit');
  }
  let best = candidate(input, full, turns[maximum]!.start, budget);
  if (!candidateFits(best.request, budget)) {
    const compacted = compactIntraTurn(best.request, protectedIds, budget, candidateFits);
    if (compacted !== undefined) return { ...best, request: compacted };
    throw new BudgetExceeded('context_input_limit');
  }
  let low = 1; let high = maximum - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2); const next = candidate(input, full, turns[middle]!.start, budget);
    if (candidateFits(next.request, budget)) { best = next; high = middle - 1; } else low = middle + 1;
  }
  return best;
}
function projectedFit(projection: ProjectObservations | undefined) {
  const views = new WeakMap<ModelRequest, ModelRequest>();
  const project = (raw: ModelRequest): ModelRequest => {
    if (projection === undefined) return raw;
    const cached = views.get(raw);
    if (cached !== undefined) return cached;
    const view = { ...raw, messages: projection(raw.messages) };
    views.set(raw, view);
    return view;
  };
  return { project, fit: (raw: ModelRequest, budget: ContextBudget) => fits(project(raw), budget) };
}

/** Recency-first complete turns. Canonical history/ledger are never edited or replaced. */
export function prepareContext(input: ContextInput, capabilities: ModelCapabilities, now: number, options: Partial<ContextBudget>,
  previous?: ContextCheckpoint, start?: MessageId, projection?: ProjectObservations) {
  const budget = resolveContextBudget(options); const full = assembleContext(input, capabilities, now);
  if (previous !== undefined) assertContextCheckpoint(input, previous, budget);
  const { project, fit } = projectedFit(projection);
  const preserve = anchor(input, previous, start); const selected = select(input, full.request, preserve, budget, fit);
  const outbound = project(selected.request);
  const request = Object.freeze({ ...outbound, messages: projectMedia(outbound.messages, capabilities.contentTypes) });
  const estimate = estimateContextText(request);
  const checkpoint: ContextCheckpoint = Object.freeze({ version: 2, conversationId: input.conversationId, runId: input.runId,
    preserveFromMessageId: preserve, coveredMessages: selected.covered, sourceDigest: selected.digest, excerpt: selected.excerpt,
    report: Object.freeze({ inputMessages: full.request.messages.length, selectedMessages: request.messages.length, omittedMessages: selected.covered,
      beforeTokens: full.estimate.tokens, afterTokens: estimate.tokens, inputBytes: bytes(request), approximate: true,
      hasUnpricedMedia: estimate.hasUnpricedMedia, excludesProviderFraming: true }) });
  return { request, estimate, checkpoint };
}
