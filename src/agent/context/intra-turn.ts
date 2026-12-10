import type { ContextBudget } from '../../contracts/context/budget.js';
import type { IntraTurnCompaction } from '../../contracts/context/checkpoint.js';
import type { MessageId } from '../../contracts/identity/ids.js';
import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from '../../contracts/messages/message.js';
import type { ModelRequest } from '../../contracts/models/gateway.js';
import { containsFailureEvidence, extractKeyFacts, rawContentText } from './key-facts.js';
import { jsonBytes, memoizedByMessage } from './memo.js';

const COMPACTED_TEXT_BLOCK = Object.freeze({ type: 'text' as const, text: '[Assistant text compacted]' });
const MAX_PROTECTED_SKILLS = 8;
const MIN_SUMMARY_OMITTED_BYTES = 2000;
const renderings = new WeakMap<Message, { readonly source: Message; readonly mode: IntraTurnCompaction[1] }>();

function withText(message: ToolResultMessage, text: string): ToolResultMessage {
  return Object.freeze({ ...message, content: Object.freeze([Object.freeze({ type: 'text' as const, text })]) });
}

/** Header-only form; viper-pro parses this exact prefix (`^\[Tool output compacted \((\d+) bytes omitted\)\]`). */
const headerOnlyToolMessage = memoizedByMessage((message: ToolResultMessage): ToolResultMessage => {
  const header = `[Tool output compacted (${jsonBytes(message.content)} bytes omitted)]`;
  const overflow = rawContentText(message).match(/\.viper\/tmp\/mcp-output-[a-z0-9-]+\.txt\b/i)?.[0];
  return withText(message, overflow ? `${header}\nFull output: ${overflow}` : header);
});

const compactedToolMessage = memoizedByMessage((message: ToolResultMessage): ToolResultMessage => {
  const omitted = jsonBytes(message.content);
  const header = headerOnlyToolMessage(message);
  const summary = omitted > MIN_SUMMARY_OMITTED_BYTES ? extractKeyFacts(rawContentText(message)) : '';
  if (!summary) return header;
  const candidate = withText(message, `${(header.content[0] as { text: string }).text}\n${summary}`);
  return jsonBytes(candidate.content) < omitted ? candidate : header;
});

function compactedArgs(args: ToolCall['arguments']): ToolCall['arguments'] {
  const kept: Record<string, unknown> = { _compacted: true };
  for (const key of ['path', 'startLine', 'endLine', 'offset', 'limit'] as const) {
    const value = args[key];
    if ((typeof value === 'string' && value.length <= 240) || (typeof value === 'number' && Number.isFinite(value))) {
      kept[key] = value;
    }
  }
  return Object.freeze(kept) as ToolCall['arguments'];
}

function compactedCall(call: ToolCall): ToolCall {
  const compact = compactedArgs(call.arguments);
  return jsonBytes(call.arguments) > jsonBytes(compact)
    ? Object.freeze({ ...call, arguments: compact })
    : call;
}

const COMPACTED_TEXT_BYTES = jsonBytes([COMPACTED_TEXT_BLOCK]);
const compactedAssistantMessage = memoizedByMessage((message: AssistantMessage): AssistantMessage => {
  const content = message.content.length > 0 && jsonBytes(message.content) > COMPACTED_TEXT_BYTES
    ? Object.freeze([COMPACTED_TEXT_BLOCK])
    : message.content;
  const toolCalls = message.toolCalls ? Object.freeze(message.toolCalls.map(compactedCall)) : undefined;
  return Object.freeze(toolCalls ? { ...message, content, toolCalls } : { ...message, content });
});

function compactMessage(message: Message): Message {
  if (renderings.has(message)) return message;
  const next = message.role === 'tool' ? compactedToolMessage(message)
    : message.role === 'assistant' ? compactedAssistantMessage(message) : message;
  return recordRendering(message, next, 'summary');
}

function recordRendering(source: Message, output: Message, mode: IntraTurnCompaction[1]): Message {
  if (output !== source) renderings.set(output, { source, mode });
  return output;
}

function compactHeader(message: Message): Message {
  const source = renderings.get(message)?.source ?? message;
  if (source.role !== 'tool' || renderings.get(message)?.mode === 'header') return message;
  return recordRendering(source, headerOnlyToolMessage(source), 'header');
}

export function replayIntraTurn(entries: readonly IntraTurnCompaction[] = []) {
  const modes = new Map(entries);
  return (messages: readonly Message[]): readonly Message[] => modes.size === 0 ? messages : messages.map(message => {
    const mode = modes.get(message.id);
    return mode === 'header' ? compactHeader(message) : mode === 'summary' ? compactMessage(message) : message;
  });
}

export function intraTurnPlan(messages: readonly Message[], history: readonly Message[]): readonly IntraTurnCompaction[] {
  const canonicalIds = new Set(history.map(message => message.id));
  return messages.flatMap(message => {
    const rendering = renderings.get(message);
    return rendering !== undefined && canonicalIds.has(message.id) ? [[message.id, rendering.mode] as const] : [];
  });
}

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

const shrinks = (before: Message, after: Message) => jsonBytes(before.content) > jsonBytes(after.content);

function compactableToolIndices(
  messages: readonly Message[],
  protectedIds: ReadonlySet<MessageId>,
  include: (index: number) => boolean,
): readonly number[] {
  const indices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== 'tool' || message.outcome === 'unknown' || !protectedIds.has(message.id) || !include(i)) continue;
    if (!renderings.has(message) && shrinks(message, compactedToolMessage(message))) indices.push(i);
  }
  return indices;
}

function unknownCallIds(messages: readonly Message[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role === 'tool' && message.outcome === 'unknown') ids.add(message.toolCallId);
  }
  return ids;
}

function compactableAssistantIndices(messages: readonly Message[], protectedIds: ReadonlySet<MessageId>): readonly number[] {
  const protectedCalls = unknownCallIds(messages);
  const indices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== 'assistant' || !protectedIds.has(message.id) || renderings.has(message)) continue;
    if (message.toolCalls?.some(call => protectedCalls.has(call.id))) continue;
    if (jsonBytes(message) > jsonBytes(compactedAssistantMessage(message))) indices.push(i);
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
  compact: Compactor = compactMessage): StageResult {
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

/** Stage 4: key-facts summaries (oldest first) shrink to the bare header measured from the original output. */
function headerOnlyStage(current: ModelRequest, eligible: ReadonlySet<MessageId>, budget: ContextBudget, fits: Fits): StageResult {
  const indices = current.messages.flatMap((message, index) => message.role === 'tool' && eligible.has(message.id)
    && renderings.get(message)?.mode === 'summary' && shrinks(message, compactHeader(message)) ? [index] : []);
  return binaryCompact(current, indices, budget, fits, compactHeader);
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
 * and tool arguments; Stage 3 compacts protected skill_read outputs; Stage 4 drops the key facts of every compacted tool
 * output (header only, ~50 B each) when the summaries themselves still exceed the budget. Every stage is deterministic.
 */
export function compactIntraTurn(request: ModelRequest, protectedIds: ReadonlySet<MessageId>, budget: ContextBudget,
  fits: Fits, aggressive = true): ModelRequest | undefined {
  const skills = protectedSkillIndices(request.messages, protectedIds);
  const older = withoutUnreadToolBatch(request.messages, protectedIds);
  if (older !== protectedIds || !aggressive) {
    const keptTail = compactStages(request, older, skills, budget, fits, true);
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
  const indices = compactableToolIndices(request.messages, eligible, index => {
    const message = request.messages[index];
    if (message?.role !== 'tool' || message.outcome !== 'success' || skills.has(message.toolCallId)
      || !message.content.every(block => block.type === 'text' || block.type === 'json')
      || jsonBytes(message.content) <= MIN_SUMMARY_OMITTED_BYTES) return false;
    const raw = rawContentText(message);
    return raw.trim().length > 0 && !containsFailureEvidence(raw);
  });
  return binaryCompact(request, indices, budget, fits).request;
}

function compactStages(request: ModelRequest, eligible: ReadonlySet<MessageId>, skills: ReadonlySet<number>, budget: ContextBudget,
  fits: Fits, keepSkills = false): ModelRequest | undefined {
  const stage1Indices = compactableToolIndices(request.messages, eligible, index => !skills.has(index));
  const stage1 = binaryCompact(request, stage1Indices, budget, fits);
  if (stage1.fitted) return stage1.request;
  const stage2 = binaryCompact(stage1.request, compactableAssistantIndices(stage1.request.messages, eligible), budget, fits);
  if (stage2.fitted) return stage2.request;
  // Proactive path (keepSkills): older key-facts stubs still shrink to bare headers (skill reads stay untouched). Without this the
  // stubs of a long run only ever accumulate, so each compaction lands at a higher floor (measured 2026-12-11: 123k real tokens).
  if (keepSkills) {
    const bare = headerOnlyStage(stage2.request, eligible, budget, fits);
    return bare.fitted ? bare.request : undefined;
  }
  const stage3Indices = compactableToolIndices(stage2.request.messages, eligible, index => skills.has(index));
  const stage3 = binaryCompact(stage2.request, stage3Indices, budget, fits);
  if (stage3.fitted) return stage3.request;
  const stage4 = headerOnlyStage(stage3.request, eligible, budget, fits);
  return stage4.fitted ? stage4.request : undefined;
}
