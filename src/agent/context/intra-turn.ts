import type { ContextBudget } from '../../contracts/context/budget.js';
import type { MessageId } from '../../contracts/identity/ids.js';
import type { Message } from '../../contracts/messages/message.js';
import type { ModelRequest } from '../../contracts/models/gateway.js';
import { containsFailureEvidence, rawContentText } from './key-facts.js';
import { jsonBytes } from './memo.js';
import { assistantCompaction } from './assistant-retention.js';
import { LEGACY_MIN_SUMMARY_BYTES, renderingMode, renderMessage, shrinksContent, SMALL_RESULT_BYTES } from './intra-turn-render.js';

export { intraTurnPlan, replayIntraTurn } from './intra-turn-render.js';

const MAX_PROTECTED_SKILLS = 8;

function isSkillReadTool(name: string): boolean {
  return name === 'skill_read' || name.endsWith('__skill_read');
}

/**
 * The first MAX_PROTECTED_SKILLS skill_read results of the active turn stay intact during Stages 1-2. Membership is
 * prefix-stable: a later skill_read never displaces an earlier one, so protection cannot shift between requests of the
 * same turn and reorder Stage 1 (which would let earlier Stage 2/3 compactions re-expand and rewrite the provider cache).
 * Later skill reads are compacted as ordinary tool outputs (newest last).
 */
function protectedSkillIndices(messages: readonly Message[], protectedIds: ReadonlySet<MessageId>): ReadonlySet<number> {
  const callNames = new Map<string, string>();
  const skills = new Set<number>();
  for (let i = 0; i < messages.length && skills.size < MAX_PROTECTED_SKILLS; i++) {
    const message = messages[i]!;
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) callNames.set(call.id, call.name);
    } else if (message.role === 'tool' && protectedIds.has(message.id) && isSkillReadTool(callNames.get(message.toolCallId) ?? '')) {
      skills.add(i);
    }
  }
  return skills;
}

function compactableToolIndices(
  messages: readonly Message[],
  protectedIds: ReadonlySet<MessageId>,
  include: (index: number) => boolean,
  compact: Compactor,
): readonly number[] {
  const indices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== 'tool' || message.outcome === 'unknown' || !protectedIds.has(message.id) || !include(i)) continue;
    if (renderingMode(message) === undefined && shrinksContent(message, compact(message, i))) indices.push(i);
  }
  return indices;
}

type Compactor = (message: Message, index: number) => Message;

function applyCompaction(messages: readonly Message[], indices: readonly number[], count: number, compact: Compactor): readonly Message[] {
  const targets = new Set(indices.slice(0, count));
  return Object.freeze(messages.map((message, index) => (targets.has(index) ? compact(message, index) : message)));
}

type Fits = (candidate: ModelRequest, budget: ContextBudget) => boolean;
interface StageResult { readonly request: ModelRequest; readonly fitted: boolean }

/**
 * Prompt-cache stability. Compacting only the minimal count makes every following request of a growing turn compact
 * one more old output, which rewrites the provider's cached prefix from that message on (measured: ~190k tokens
 * re-written on 12 consecutive calls, 2026-12-03). The minimal count is therefore rounded up to the end of a fixed
 * byte bucket (BUCKET_SHARE of the window, measured on the uncompacted outputs, oldest first). Bucket edges depend only
 * on earlier messages, so later requests reuse the same count until the turn has grown by a whole bucket.
 * The RECENT_KEPT newest compactable outputs are never pulled in by the rounding (only by the minimal fit itself).
 */
const BUCKET_SHARE = 0.25;
const RECENT_KEPT = 2;

function bucketBytes(budget: ContextBudget): number {
  const window = Number(budget.windowTokens);
  return Number.isFinite(window) && window > 0 ? Math.max(4096, Math.floor(window * 4 * BUCKET_SHARE)) : 0;
}

/** Largest count >= minimal whose compacted outputs end inside the bucket that contains output #minimal. */
export function bucketedCount(sizes: readonly number[], minimal: number, chunk: number): number {
  if (chunk <= 0 || minimal <= 0 || minimal >= sizes.length) return minimal;
  const cap = Math.max(minimal, sizes.length - RECENT_KEPT);
  let total = 0;
  for (let i = 0; i < minimal; i++) total += sizes[i]!;
  const edge = (Math.floor(Math.max(0, total - 1) / chunk) + 1) * chunk;
  let count = minimal;
  while (count < cap && total + sizes[count]! <= edge) total += sizes[count++]!;
  return count;
}

function binaryCompact(request: ModelRequest, indices: readonly number[], budget: ContextBudget, fits: Fits,
  compact: Compactor): StageResult {
  if (indices.length === 0) return { request, fitted: false };
  const at = (count: number): ModelRequest => ({ ...request, messages: applyCompaction(request.messages, indices, count, compact) });
  const maxRequest = at(indices.length);
  // Reanchoring a deduplicated tool result can temporarily grow the projected request. Retain only measured fits.
  if (!fits(maxRequest, budget)) {
    const first = at(1);
    return fits(first, budget) ? { request: first, fitted: true } : { request: maxRequest, fitted: false };
  }
  let best = maxRequest;
  let low = 1;
  let high = indices.length;
  let minimal = indices.length;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = at(middle);
    if (fits(candidate, budget)) { best = candidate; minimal = middle; high = middle - 1; } else low = middle + 1;
  }
  const sizes = indices.map(index => jsonBytes(request.messages[index]!.content));
  const count = bucketedCount(sizes, minimal, bucketBytes(budget));
  const rounded = count === indices.length ? maxRequest : at(count);
  return { request: fits(rounded, budget) ? rounded : best, fitted: true };
}

const isSmallResult = (message: Message) => jsonBytes(message.content) <= SMALL_RESULT_BYTES;

/** Stages 4-5: summaries (oldest first) shrink to the header with two fact lines, then to the bare header. */
function stubStage(request: ModelRequest, eligible: ReadonlySet<MessageId>, budget: ContextBudget, fits: Fits,
  mode: 'header_facts_v1' | 'header'): StageResult {
  const compact: Compactor = message => renderMessage(message, mode);
  const indices = request.messages.flatMap((message, index) => {
    const current = message.role === 'tool' && eligible.has(message.id) ? renderingMode(message) : undefined;
    return (current === 'summary' || current === 'header_facts_v1') && shrinksContent(message, compact(message, index)) ? [index] : [];
  });
  return binaryCompact(request, indices, budget, fits, compact);
}

function stubStages(request: ModelRequest, eligible: ReadonlySet<MessageId>, budget: ContextBudget, fits: Fits,
  bareStubs: boolean): StageResult {
  const withFacts = stubStage(request, eligible, budget, fits, 'header_facts_v1');
  return withFacts.fitted || !bareStubs ? withFacts : stubStage(withFacts.request, eligible, budget, fits, 'header');
}

function withoutUnreadToolBatch(messages: readonly Message[], eligible: ReadonlySet<MessageId>): ReadonlySet<MessageId> {
  const tail = [...messages].reverse().find(message => message.role === 'assistant');
  if (tail?.role !== 'assistant' || tail.toolCalls === undefined || !eligible.has(tail.id)) return eligible;
  const calls = new Set(tail.toolCalls.map(call => call.id));
  const older = new Set(eligible);
  older.delete(tail.id);
  for (const message of messages) if (message.role === 'tool' && calls.has(message.toolCallId)) older.delete(message.id);
  return older;
}

/**
 * Fallback compaction inside the active turn when inter-turn summarization alone still exceeds the context budget.
 * Stage 1 compacts oldest completed non-skill tool outputs (keeping key facts); Stage 2 compacts oldest assistant text
 * and tool arguments; Stage 3 compacts protected skill_read outputs; Stage 4 cuts summaries that still exceed the budget to
 * two fact lines; Stage 5 drops those too (header only, ~50 B each). Every stage is deterministic.
 * Older completed evidence goes first; the unread tool batch and small results are kept intact when possible.
 * `bareStubs = false` stops before Stage 5, so a caller can try a roomier target before any result loses its last facts.
 */
export function compactIntraTurn(request: ModelRequest, protectedIds: ReadonlySet<MessageId>, budget: ContextBudget,
  fits: Fits, aggressive = true, bareStubs = true): ModelRequest | undefined {
  const skills = protectedSkillIndices(request.messages, protectedIds);
  const older = withoutUnreadToolBatch(request.messages, protectedIds);
  if (older !== protectedIds || !aggressive) {
    const keptTail = compactStages(request, older, skills, budget, fits, true, bareStubs);
    if (keptTail !== undefined || !aggressive) return keptTail;
  }
  // A very large unread batch may itself exceed the hard context limit.
  return compactStages(request, protectedIds, skills, budget, fits);
}

/** Partial progress toward a soft target, using only extractive summaries of older successful tool results. */
export function compactInheritedToolResults(request: ModelRequest, eligible: ReadonlySet<MessageId>, budget: ContextBudget,
  fits: Fits): ModelRequest {
  const calls = request.messages.flatMap(message => message.role === 'assistant' ? message.toolCalls ?? [] : []);
  const skills = new Set(calls.filter(call => isSkillReadTool(call.name)).map(call => call.id));
  const compact: Compactor = message => renderMessage(message, 'summary');
  const indices = compactableToolIndices(request.messages, eligible, index => {
    const message = request.messages[index];
    if (message?.role !== 'tool' || message.outcome !== 'success' || skills.has(message.toolCallId)
      || !message.content.every(block => block.type === 'text' || block.type === 'json')
      || jsonBytes(message.content) <= LEGACY_MIN_SUMMARY_BYTES) return false;
    const raw = rawContentText(message);
    return raw.trim().length > 0 && !containsFailureEvidence(raw);
  }, compact);
  return binaryCompact(request, indices, budget, fits, compact).request;
}

function compactStages(request: ModelRequest, eligible: ReadonlySet<MessageId>, skills: ReadonlySet<number>, budget: ContextBudget,
  fits: Fits, keepProtected = false, bareStubs = true): ModelRequest | undefined {
  const compact: Compactor = message => renderMessage(message, 'summary');
  const tools = compactableToolIndices(request.messages, eligible,
    index => !skills.has(index) && !(keepProtected && isSmallResult(request.messages[index]!)), compact);
  const ordinary = binaryCompact(request, tools, budget, fits, compact);
  if (ordinary.fitted) return ordinary.request;
  const assistant = assistantCompaction(ordinary.request.messages, eligible, budget.intraTurnAssistantNotes === true);
  const notes = binaryCompact(ordinary.request, assistant.indices, budget, fits, assistant.compact);
  if (notes.fitted) return notes.request;
  const remaining = keepProtected ? notes : compactSkillResults(notes.request, eligible, skills, budget, fits, compact);
  if (remaining.fitted) return remaining.request;
  const stubs = stubStages(remaining.request, eligible, budget, fits, bareStubs);
  if (stubs.fitted) return stubs.request;
  if (keepProtected || !budget.intraTurnAssistantNotes) return undefined;
  return compactProtectedNotes(stubs.request, eligible, budget, fits);
}

function compactProtectedNotes(request: ModelRequest, eligible: ReadonlySet<MessageId>, budget: ContextBudget, fits: Fits) {
  const fallback = assistantCompaction(request.messages, eligible, false, true);
  const last = binaryCompact(request, fallback.indices, budget, fits, fallback.compact);
  return last.fitted ? last.request : undefined;
}

function compactSkillResults(request: ModelRequest, eligible: ReadonlySet<MessageId>, skills: ReadonlySet<number>,
  budget: ContextBudget, fits: Fits, compact: Compactor): StageResult {
  const indices = compactableToolIndices(request.messages, eligible, index => skills.has(index), compact);
  return binaryCompact(request, indices, budget, fits, compact);
}
