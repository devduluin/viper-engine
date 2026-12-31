import type { ContextBudget } from '../../contracts/context/budget.js';
import { resolveContextBudget } from '../../contracts/context/budget.js';
import type { ContextCheckpoint, ToolRecallReport } from '../../contracts/context/checkpoint.js';
import type { Message, ContextMessage } from '../../contracts/messages/message.js';
import type { MessageId } from '../../contracts/identity/ids.js';
import type { ModelCapabilities, ModelRequest } from '../../contracts/models/gateway.js';
import { BudgetExceeded } from '../policies/limits.js';
import { assembleContext } from './assemble.js';
import type { ContextInput } from './assemble.js';
import { estimateContextText } from './estimate.js';
import { historyTurns } from './turns.js';
import { prefixDigest, summarizedPrefix } from './summary.js';
import type { SummarySource } from './summary.js';
import { assertContextCheckpoint, boundSource } from './checkpoint.js';
import { assertMessageHistory } from '../../contracts/messages/history.js';
import { withDiscoveryExchanges } from './transient.js';
import { projectMedia } from './media.js';
import { measuredRequestBytes } from './metrics.js';
import { compactInheritedToolResults, compactIntraTurn, intraTurnPlan, replayIntraTurn } from './intra-turn.js';
import { inheritedHistoryCut } from './inherited-history.js';
import { toolRecallProjection } from './tool-recall.js';

interface Selection { readonly request: ModelRequest; readonly covered: number; readonly digest: string; readonly excerpt: string }
type ProjectObservations = (messages: readonly Message[], request: ModelRequest) => readonly Message[];
const bytes = measuredRequestBytes;
/** v4 (facts) implies v3 sections; v3 requires the anchors opt-in. */
const summaryVersion = (budget: ContextBudget): 2 | 3 | 4 =>
  budget.historySummaryFacts === true ? 4 : budget.historySummaryAnchors === true ? 3 : 2;
function fits(request: ModelRequest, budget: ContextBudget): boolean {
  return bytes(request) <= budget.maxInputBytes && estimateContextText(request).tokens + request.maxOutputTokens + budget.framingReserveTokens <= budget.windowTokens;
}
// A window-first anchor makes every turn protected, so no cut is legal and the whole inherited window is sent
// uncompacted. Redirect only that pathological anchor to the active request; explicit mid-window anchors are kept.
function anchor(input: ContextInput, previous?: ContextCheckpoint, start?: MessageId): MessageId {
  const lastUser = [...input.history.messages].reverse().find((message): message is ContextMessage => message.role === 'user');
  const id = start ?? previous?.preserveFromMessageId ?? lastUser?.id ?? input.history.messages[0]?.id;
  if (id === undefined) throw new Error('Context history is empty');
  if (!input.history.messages.some(message => message.id === id)) throw new Error('Context anchor missing from history'); return id;
}
/**
 * A window-first anchor on an untouched checkpoint protects every turn, so nothing may be cut and the whole inherited
 * window is sent. The active request is a legal alternative anchor for that case only; both are estimated below.
 */
function bulkHistoryAnchor(previous: ContextCheckpoint | undefined, messages: readonly Message[], preserve: MessageId): MessageId | undefined {
  if (previous !== undefined && previous.coveredMessages > 0) return undefined;
  const lastUser = [...messages].reverse().find(message => message.role === 'user');
  if (lastUser === undefined || lastUser.id === preserve || preserve !== messages[0]?.id) return undefined;
  return lastUser.id;
}
function candidate(input: ContextInput & SummarySource, full: ModelRequest, historyView: readonly Message[], covered: number, budget: ContextBudget): Selection {
  const prefix = input.history.messages.slice(0, covered);
  const summary = summarizedPrefix(input, prefix, budget.maxSummaryBytes, summaryVersion(budget));
  const instructions = (input.instructions?.length ?? 0) + (input.evidence?.length ?? 0);
  const messages: readonly Message[] = withDiscoveryExchanges([...full.messages.slice(0, instructions), summary.message,
    ...historyView.slice(covered)], input.discoveryExchanges);
  assertMessageHistory(messages, { allowPendingToolCalls: false });
  return { request: { ...full, messages }, covered, digest: summary.digest, excerpt: summary.excerpt };
}
/**
 * Prompt-cache stability: the summary sits right after the system messages, so every move of the cut rewrites the whole cached prefix.
 * Within a run the previous cut is kept while it still fits, and when it must move it jumps far enough to leave CUT_HEADROOM of the
 * input allowance free, so the following steps do not move it again. Omitted messages stay represented in the summary excerpt.
 */
// Within an already-cached run, preserve the active prefix cut across modest growth instead of rewriting the full cache.
const CUT_HEADROOM = 0.15;
const WARM_CACHE_HYSTERESIS = 0.4;
// Rewrite a warm prefix in deep batches so most cache runway stays append-only; fall back if recent evidence needs room.
const PROACTIVE_HEADROOM = 0.72;
const FALLBACK_PROACTIVE_HEADROOM = 0.4;
function withHeadroom(budget: ContextBudget, maxOutputTokens: number, headroom = CUT_HEADROOM): ContextBudget {
  const reserved = maxOutputTokens + budget.framingReserveTokens;
  const tokens = reserved + Math.floor(Math.max(0, budget.windowTokens - reserved) * (1 - headroom));
  return { ...budget, windowTokens: Math.max(1, tokens), maxInputBytes: Math.max(1, Math.floor(budget.maxInputBytes * (1 - headroom))) };
}
function warmPrefixLimit(hard: ContextBudget, previous: ContextCheckpoint | undefined,
  preserveWarmPrefix: boolean, maxOutputTokens: number): ContextBudget | undefined {
  const target = hard.compactAtTokens;
  if (previous === undefined || !preserveWarmPrefix || target === undefined || target >= hard.windowTokens) return undefined;
  const usable = Math.max(0, target - maxOutputTokens - hard.framingReserveTokens);
  return { ...hard, windowTokens: Math.min(hard.windowTokens, target + Math.floor(usable * WARM_CACHE_HYSTERESIS)) };
}
interface CutSearch { readonly selectCut: (covered: number) => Selection; readonly full: ModelRequest;
  readonly turns: readonly { readonly start: number }[]; readonly budget: ContextBudget; readonly candidateFits: typeof fits;
  readonly aggressive: boolean }
/** Smallest turn index in [1, maximum) whose candidate fits `limit`; `fallback` when none does. */
function smallestFit(search: CutSearch, maximum: number, limit: ContextBudget, fallback: Selection): Selection {
  let best = fallback; let low = 1; let high = maximum - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2); const next = search.selectCut(search.turns[middle]!.start);
    if (search.candidateFits(next.request, limit)) { best = next; high = middle - 1; } else low = middle + 1;
  }
  return best;
}
function previousCut(search: CutSearch, maximum: number, previous: ContextCheckpoint | undefined, limit: ContextBudget): Selection | undefined {
  const covered = previous?.coveredMessages ?? 0;
  const index = covered > 0 ? search.turns.findIndex(turn => turn.start === covered) : -1;
  if (index < 1 || index > maximum) return undefined;
  const kept = search.selectCut(covered);
  return search.candidateFits(kept.request, limit) ? kept : undefined;
}
function stableCut(search: CutSearch, maximum: number, deepest: Selection): Selection {
  const roomy = withHeadroom(search.budget, search.full.maxOutputTokens);
  const jump = search.candidateFits(deepest.request, roomy) ? deepest : undefined;
  if (jump !== undefined) return smallestFit(search, maximum, roomy, jump);
  return smallestFit(search, maximum, search.budget, deepest);
}
function keptSelection(search: CutSearch, maximum: number, previous: ContextCheckpoint | undefined,
  uncut: Selection, warmBudget: ContextBudget | undefined): Selection | undefined {
  const limit = maximum >= 1 && warmBudget !== undefined ? warmBudget : search.budget;
  const resumed = previousCut(search, maximum, previous, limit);
  if (resumed !== undefined) return resumed;
  return !previous?.coveredMessages && search.candidateFits(uncut.request, limit) ? uncut : undefined;
}
function select(input: ContextInput, original: ModelRequest, preserve: MessageId, budget: ContextBudget, candidateFits: typeof fits,
  previous: ContextCheckpoint | undefined, aggressive: boolean, warmBudget?: ContextBudget): Selection | undefined {
  const full = { ...original, messages: replayIntraTurn(previous?.intraTurn)(original.messages) };
  const uncut = { request: full, covered: 0, digest: prefixDigest(input, []), excerpt: '' };
  if (!previous?.coveredMessages && candidateFits(full, budget)) return uncut;
  const turns = historyTurns(input.history.messages, preserve);
  const protectedIndex = turns.findIndex(turn => turn.protected);
  const maximum = Math.min(protectedIndex, Math.max(0, turns.length - budget.recentTurns));
  const byId = new Map(full.messages.map(message => [message.id, message]));
  const historyView = input.history.messages.map(message => byId.get(message.id) ?? message);
  const selectCut = (covered: number) => candidate(input, full, historyView, covered, budget);
  const search = { selectCut, full, turns, budget, candidateFits, aggressive };
  const kept = keptSelection(search, maximum, previous, uncut, warmBudget);
  if (kept !== undefined) return kept;
  const protectedStart = turns[protectedIndex]?.start ?? input.history.messages.length;
  return finishSelection(search, maximum, uncut, historyView, protectedStart);
}

function finishSelection(search: CutSearch, maximum: number, uncut: Selection, retained: readonly Message[], protectedStart: number): Selection | undefined {
  if (maximum < 1) return compactRetained(uncut, retained, protectedStart, search);
  const deepest = search.selectCut(search.turns[maximum]!.start);
  return search.candidateFits(deepest.request, search.budget) ? stableCut(search, maximum, deepest)
    : compactRetained(deepest, retained, protectedStart, search);
}

function compactRetained(selection: Selection, retained: readonly Message[], protectedStart: number,
  { budget, candidateFits, aggressive }: CutSearch): Selection | undefined {
  // A new "continue" turn can inherit a previous run larger than the whole window. Keep its requests and standalone
  // answers in view, and compact the bulky tool exchanges even when recent-turn retention precludes a summary cut.
  const eligible = retained.slice(selection.covered).filter((message, index) => message.role === 'tool'
    || (message.role === 'assistant' && (index + selection.covered >= protectedStart || (message.toolCalls?.length ?? 0) > 0)));
  const ids = new Set(eligible.map(message => message.id));
  if (aggressive) {
    const fitted = candidateFits(selection.request, budget) ? selection.request : compactIntraTurn(selection.request, ids, budget, candidateFits);
    return fitted === undefined ? undefined : { ...selection, request: fitted };
  }
  const targets = [withHeadroom(budget, selection.request.maxOutputTokens, PROACTIVE_HEADROOM),
    withHeadroom(budget, selection.request.maxOutputTokens, FALLBACK_PROACTIVE_HEADROOM), budget];
  if (candidateFits(selection.request, targets[0]!)) return selection;
  // Give up the spare room before the last facts: bare headers are used only when the target itself cannot hold the facts.
  let request: ModelRequest | undefined;
  for (const bareStubs of [false, true]) {
    for (const target of targets) request ??= compactIntraTurn(selection.request, ids, target, candidateFits, false, bareStubs);
  }
  return request === undefined ? undefined : { ...selection, request };
}

function projectedFit(projection: ProjectObservations | undefined, contentTypes: ModelCapabilities['contentTypes'],
  recall?: ReturnType<typeof toolRecallProjection>) {
  const views = new WeakMap<ModelRequest, ModelRequest>();
  const project = (raw: ModelRequest): ModelRequest => {
    const cached = views.get(raw);
    if (cached !== undefined) return cached;
    const messages = projection?.(raw.messages, raw) ?? raw.messages;
    const view = { ...raw, messages: projectMedia(recall?.apply(messages) ?? messages, contentTypes) };
    views.set(raw, view);
    return view;
  };
  return { project, fit: (raw: ModelRequest, budget: ContextBudget) => fits(project(raw), budget) };
}

function initialSelection(input: ContextInput, full: ModelRequest, budget: ContextBudget, preserve: MessageId,
  proactive: ContextBudget, fit: (raw: ModelRequest, budget: ContextBudget) => boolean, previous?: ContextCheckpoint): Selection | undefined {
  if (previous !== undefined) return undefined;
  const cut = inheritedHistoryCut(input.history.messages, preserve, budget);
  if (cut === 0) return undefined;
  const first = candidate(input, full, input.history.messages, cut, budget);
  return fit(first.request, proactive) ? first : undefined;
}

function compactColdHistory(history: readonly Message[], selection: Selection, preserve: MessageId,
  budget: ContextBudget, proactive: ContextBudget, fit: typeof fits): Selection {
  if (fit(selection.request, proactive)) return selection;
  const recent = historyTurns(history, preserve).at(-budget.recentTurns)?.start ?? 0;
  const active = history.findIndex(message => message.id === preserve);
  const eligible = new Set(history.slice(selection.covered, Math.min(recent, active)).map(message => message.id));
  if (eligible.size === 0) return selection;
  // A large required suffix may exceed the soft target on its own. Keep the savings from older results anyway.
  const request = compactInheritedToolResults(selection.request, eligible, proactive, fit);
  return fit(request, budget) ? { ...selection, request } : selection;
}

/** Growth per step when the soft target cannot be reached. */
const TARGET_STEP = 1.5;
/** A gentle view (nothing but old plain tool output shortened) is kept while it stays within this multiple of the target. */
const GENTLE_FACTOR = 2;
type Fit = (raw: ModelRequest, budget: ContextBudget) => boolean;
type Attempt = (limit: ContextBudget, aggressive: boolean, warm?: ContextBudget) => Selection | undefined;

/**
 * The soft target can be unreachable (large recent turns, a big output reserve). Falling straight back to the model window
 * then sent the whole history, because everything fits there (2026-12-23: 745k tokens against a 90k target). Relax the
 * target in steps instead and take the first one that fits.
 */
function relaxedSelection(budget: ContextBudget, target: number, attempt: Attempt): Selection | undefined {
  for (let limit = Math.ceil(target * TARGET_STEP); limit < budget.windowTokens; limit = Math.ceil(limit * TARGET_STEP)) {
    const selected = attempt({ ...budget, windowTokens: limit }, false);
    if (selected !== undefined) return selected;
  }
  return undefined;
}

function aboveTarget(gentle: Selection, budget: ContextBudget, target: number, fit: Fit, attempt: Attempt): Selection {
  const near = { ...budget, windowTokens: Math.min(budget.windowTokens, target * GENTLE_FACTOR) };
  return fit(gentle.request, near) ? gentle : relaxedSelection(budget, target, attempt) ?? gentle;
}

function chooseSelection(input: ContextInput, full: ModelRequest, budget: ContextBudget, preserve: MessageId,
  fit: Fit, previous: ContextCheckpoint | undefined, preserveWarmPrefix: boolean): Selection {
  const target = budget.compactAtTokens;
  const warm = warmPrefixLimit(budget, previous, preserveWarmPrefix, full.maxOutputTokens);
  const proactive = target === undefined ? budget : { ...budget, windowTokens: target };
  const attempt: Attempt = (limit, aggressive, warmLimit) => select(input, full, preserve, limit, fit, previous, aggressive, warmLimit);
  const compacted = initialSelection(input, full, budget, preserve, proactive, fit, previous)
    ?? (target === undefined ? undefined : attempt(proactive, false, warm));
  if (compacted !== undefined) return compacted;
  const selected = attempt(budget, true);
  if (selected === undefined) throw new BudgetExceeded('context_input_limit');
  if (target === undefined) return selected;
  const gentle = previous === undefined && budget.inheritedHistoryTokens !== undefined
    ? compactColdHistory(input.history.messages, selected, preserve, budget, proactive, fit) : selected;
  return aboveTarget(gentle, budget, target, fit, attempt);
}

function recallBudget(budget: ContextBudget, recall: ReturnType<typeof toolRecallProjection>): { budget: ContextBudget; report?: ToolRecallReport } {
  const targetTokens = budget.toolRecallCompactAtTokens;
  if (targetTokens === undefined) return { budget };
  const base = budget.compactAtTokens ?? budget.windowTokens;
  const reason = targetTokens >= base ? 'target_already_lower' : recall === undefined ? 'no_matching_records'
    : recall.complete ? 'matched_records' : 'incomplete_records';
  if (reason === 'matched_records') return { budget: { ...budget, compactAtTokens: targetTokens }, report: { reason, targetTokens } };
  return { budget, report: { reason, targetTokens: base } };
}

/** Builds the model request and checkpoint for one anchor choice. */
function assemble(input: ContextInput, full: ReturnType<typeof assembleContext>, budget: ContextBudget, preserve: MessageId,
  fit: (raw: ModelRequest, budget: ContextBudget) => boolean, previous: ContextCheckpoint | undefined, preserveWarmPrefix: boolean,
  project: (raw: ModelRequest) => ModelRequest, effective: ReturnType<typeof recallBudget>) {
  const selected = chooseSelection(input, full.request, effective.budget, preserve, fit, previous, preserveWarmPrefix);
  const request = Object.freeze(project(selected.request));
  const estimate = estimateContextText(request);
  const intraTurn = intraTurnPlan(selected.request.messages, input.history.messages);
  const checkpoint: ContextCheckpoint = Object.freeze({ version: summaryVersion(budget), conversationId: input.conversationId, runId: input.runId,
    preserveFromMessageId: preserve, coveredMessages: selected.covered, sourceDigest: selected.digest, excerpt: selected.excerpt,
    ...(previous?.sourceRunId === undefined ? {} : { sourceRunId: previous.sourceRunId }),
    ...(intraTurn.length === 0 ? {} : { intraTurn }),
    report: Object.freeze({ inputMessages: full.request.messages.length, selectedMessages: request.messages.length, omittedMessages: selected.covered,
      beforeTokens: full.estimate.tokens, afterTokens: estimate.tokens, inputBytes: bytes(request), approximate: true,
      hasUnpricedMedia: estimate.hasUnpricedMedia, excludesProviderFraming: true,
      ...(effective.report === undefined ? {} : { toolRecall: Object.freeze(effective.report) }) }) });
  return { request, estimate, checkpoint };
}

/** Recency-first complete turns. Canonical history/ledger are never edited or replaced. */
export function prepareContext(request: ContextInput, capabilities: ModelCapabilities, now: number, options: Partial<ContextBudget>,
  previous?: ContextCheckpoint, start?: MessageId, projection?: ProjectObservations, preserveWarmPrefix = true) {
  const input = boundSource(request, previous);
  const budget = resolveContextBudget(options); const full = assembleContext(input, capabilities, now);
  if (previous !== undefined) assertContextCheckpoint(input, previous, budget);
  const recall = budget.toolRecallBytes === undefined ? undefined : toolRecallProjection(input.history.messages, budget.toolRecallBytes);
  const { project, fit } = projectedFit(projection, capabilities.contentTypes, recall);
  const preserve = anchor(input, previous, start);
  const effective = recallBudget(budget, recall);
  const primary = assemble(input, full, budget, preserve, fit, previous, preserveWarmPrefix, project, effective);
  // The alternate anchor is only legal for the stranded case, and only adopted when it actually sends fewer tokens.
  const alternate = bulkHistoryAnchor(previous, input.history.messages, preserve);
  if (alternate === undefined) return primary;
  const secondary = assemble(input, full, budget, alternate, fit, previous, preserveWarmPrefix, project, effective);
  return secondary.estimate.tokens < primary.estimate.tokens ? secondary : primary;
}
