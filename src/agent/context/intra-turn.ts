import type { ContextBudget } from '../../contracts/context/budget.js';
import { isToolFactProfile } from '../../contracts/context/retention.js';
import type { MessageId } from '../../contracts/identity/ids.js';
import type { Message } from '../../contracts/messages/message.js';
import type { ModelRequest } from '../../contracts/models/gateway.js';
import { containsFailureEvidence, rawContentText } from './key-facts.js';
import { jsonBytes } from './memo.js';
import { assistantCompaction } from './assistant-retention.js';
import { LEGACY_MIN_SUMMARY_BYTES, MAX_MICRO_FACT_BYTES, microFactBytes, renderingMode, renderMessage, shrinksContent } from './intra-turn-render.js';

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

function bareHeader(message: Message): Message {
  return renderMessage(message, renderingMode(message) === 'summary' ? 'header' : 'header_v1');
}

function narrowSummary(message: Message): Message {
  if (renderingMode(message) === 'summary') return bareHeader(message);
  const stub = renderMessage(message, 'micro_v1');
  const bare = bareHeader(message);
  if (!shrinksContent(stub, bare) || shrinksContent(stub, message)) return bare;
  return shrinksContent(message, stub) || sameTextRendering(message, stub) ? stub : message;
}

function sameTextRendering(left: Message, right: Message): boolean {
  const a = left.content[0], b = right.content[0];
  return a?.type === 'text' && b?.type === 'text' && a.text === b.text;
}

function toolSummaries(request: ModelRequest, eligible: ReadonlySet<MessageId>, includeMicro: boolean, compact: Compactor) {
  return request.messages.flatMap((message, index) => {
    if (message.role !== 'tool' || !eligible.has(message.id)) return [];
    const mode = renderingMode(message);
    const summary = mode === 'summary' || isToolFactProfile(mode) || includeMicro && mode === 'micro_v1';
    if (!summary) return [];
    const replacement = compact(message, index);
    // A byte-identical stub still needs its micro quota accounted for, without changing the provider prefix.
    return replacement !== message && (shrinksContent(message, replacement) || renderingMode(replacement) === 'micro_v1') ? [index] : [];
  });
}

function capMicroStubs(request: ModelRequest, eligible: ReadonlySet<MessageId>): ModelRequest | undefined {
  // The mandatory headers are already charged to the request budget. Bound additional evidence separately.
  let bytes = 0;
  const oldest: { index: number; bytes: number }[] = [];
  for (const [index, message] of request.messages.entries()) {
    if (renderingMode(message) !== 'micro_v1') continue;
    const extra = microFactBytes(message);
    bytes += extra;
    if (extra > 0 && eligible.has(message.id)) oldest.push({ index, bytes: extra });
  }
  let discard = 0;
  while (bytes > MAX_MICRO_FACT_BYTES && discard < oldest.length) bytes -= oldest[discard++]!.bytes;
  if (bytes > MAX_MICRO_FACT_BYTES) return undefined;
  return discard === 0 ? request : { ...request, messages: applyCompaction(request.messages, oldest.map(entry => entry.index), discard, bareHeader) };
}

/** Spend a bounded share on one scalar per result before dropping the oldest stubs under pressure. */
function compactToolStubs(request: ModelRequest, eligible: ReadonlySet<MessageId>, budget: ContextBudget, fits: Fits,
  keepBoundedFacts: boolean): StageResult {
  const narrow = binaryCompact(request, toolSummaries(request, eligible, false, narrowSummary), budget, fits, narrowSummary);
  const capped = capMicroStubs(narrow.request, eligible);
  if (capped === undefined) return { request, fitted: false };
  if (fits(capped, budget)) return { request: capped, fitted: true };
  // A soft headroom probe can back off to the next budget before discarding facts within their allowance.
  if (keepBoundedFacts) return { request: capped, fitted: false };
  return binaryCompact(capped, toolSummaries(capped, eligible, true, bareHeader), budget, fits, bareHeader);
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
 * Prefer older completed evidence and try to keep the unread tool batch intact. `softProbe` marks a headroom probe that
 * may fail and back off to a larger target before bounded facts are discarded; the final proactive pass at the real
 * target must pass false, or a target that only bare headers reach would leave the request uncompacted.
 */
export function compactIntraTurn(request: ModelRequest, protectedIds: ReadonlySet<MessageId>, budget: ContextBudget,
  fits: Fits, aggressive = true, softProbe = !aggressive): ModelRequest | undefined {
  const skills = protectedSkillIndices(request.messages, protectedIds);
  const older = withoutUnreadToolBatch(request.messages, protectedIds);
  if (older !== protectedIds || !aggressive) {
    const keptTail = compactStages(request, older, skills, budget, fits, true, softProbe && budget.intraTurnToolFacts !== undefined);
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
  const compact: Compactor = message => renderMessage(message, budget.intraTurnToolFacts ?? 'summary');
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
  fits: Fits, keepSkills = false, keepBoundedFacts = false): ModelRequest | undefined {
  const compact: Compactor = message => renderMessage(message, budget.intraTurnToolFacts ?? 'summary');
  const tools = compactableToolIndices(request.messages, eligible, index => !skills.has(index), compact);
  const ordinary = binaryCompact(request, tools, budget, fits, compact);
  if (ordinary.fitted) return ordinary.request;
  const assistant = assistantCompaction(ordinary.request.messages, eligible, budget.intraTurnAssistantNotes === true);
  const notes = binaryCompact(ordinary.request, assistant.indices, budget, fits, assistant.compact);
  if (notes.fitted) return notes.request;
  const remaining = keepSkills ? notes : compactSkillResults(notes.request, eligible, skills, budget, fits, compact);
  if (remaining.fitted) return remaining.request;
  const stubs = compactToolStubs(remaining.request, eligible, budget, fits, keepBoundedFacts);
  if (stubs.fitted) return stubs.request;
  if (keepSkills || !budget.intraTurnAssistantNotes) return undefined;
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
