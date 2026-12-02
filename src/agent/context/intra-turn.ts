import type { ContextBudget } from '../../contracts/context/budget.js';
import type { MessageId } from '../../contracts/identity/ids.js';
import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from '../../contracts/messages/message.js';
import type { ModelRequest } from '../../contracts/models/gateway.js';
import { extractKeyFacts, rawContentText } from './key-facts.js';

const encoder = new TextEncoder();
const COMPACTED_ARGS = Object.freeze({ _compacted: true });
const COMPACTED_TEXT_BLOCK = Object.freeze({ type: 'text' as const, text: '[Assistant text compacted]' });
const MAX_PROTECTED_SKILLS = 8;
const MIN_SUMMARY_OMITTED_BYTES = 2000;

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function withText(message: ToolResultMessage, text: string): ToolResultMessage {
  return Object.freeze({ ...message, content: Object.freeze([Object.freeze({ type: 'text' as const, text })]) });
}

/** Header-only form; viper-pro parses this exact prefix (`^\[Tool output compacted \((\d+) bytes omitted\)\]`). */
function headerOnlyToolMessage(message: ToolResultMessage): ToolResultMessage {
  return withText(message, `[Tool output compacted (${jsonBytes(message.content)} bytes omitted)]`);
}

function compactedToolMessage(message: ToolResultMessage): ToolResultMessage {
  const omitted = jsonBytes(message.content);
  const header = headerOnlyToolMessage(message);
  const summary = omitted > MIN_SUMMARY_OMITTED_BYTES ? extractKeyFacts(rawContentText(message)) : '';
  if (!summary) return header;
  const candidate = withText(message, `${(header.content[0] as { text: string }).text}\n${summary}`);
  return jsonBytes(candidate.content) < omitted ? candidate : header;
}

function compactedCall(call: ToolCall): ToolCall {
  return jsonBytes(call.arguments) > jsonBytes(COMPACTED_ARGS)
    ? Object.freeze({ ...call, arguments: COMPACTED_ARGS })
    : call;
}

function compactedAssistantMessage(message: AssistantMessage): AssistantMessage {
  const content = message.content.length > 0 && jsonBytes(message.content) > jsonBytes([COMPACTED_TEXT_BLOCK])
    ? Object.freeze([COMPACTED_TEXT_BLOCK])
    : message.content;
  const toolCalls = message.toolCalls ? Object.freeze(message.toolCalls.map(compactedCall)) : undefined;
  return Object.freeze(toolCalls ? { ...message, content, toolCalls } : { ...message, content });
}

function compactMessage(message: Message): Message {
  if (message.role === 'tool') return compactedToolMessage(message);
  if (message.role === 'assistant') return compactedAssistantMessage(message);
  return message;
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
    if (shrinks(message, compactedToolMessage(message))) indices.push(i);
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
    if (message.role !== 'assistant' || !protectedIds.has(message.id)) continue;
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

function binaryCompact(request: ModelRequest, indices: readonly number[], budget: ContextBudget, fits: Fits,
  compact: Compactor = compactMessage): StageResult {
  if (indices.length === 0) return { request, fitted: false };
  const at = (count: number): ModelRequest => ({ ...request, messages: applyCompaction(request.messages, indices, count, compact) });
  const maxRequest = at(indices.length);
  if (!fits(maxRequest, budget)) return { request: maxRequest, fitted: false };
  let low = 1;
  let high = indices.length;
  let best = maxRequest;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const next = at(middle);
    if (fits(next, budget)) { best = next; high = middle - 1; } else low = middle + 1;
  }
  return { request: best, fitted: true };
}

/** Stage 4: key-facts summaries (oldest first) shrink to the bare header measured from the original output. */
function headerOnlyStage(original: readonly Message[], current: ModelRequest, compacted: readonly number[], budget: ContextBudget,
  fits: Fits): StageResult {
  const headerAt = (index: number) => headerOnlyToolMessage(original[index] as ToolResultMessage);
  const indices = [...compacted].sort((a, b) => a - b).filter(index => shrinks(current.messages[index]!, headerAt(index)));
  return binaryCompact(current, indices, budget, fits, (_message, index) => headerAt(index));
}

/**
 * Fallback compaction inside the active turn when inter-turn summarization alone still exceeds the context budget.
 * Stage 1 compacts oldest completed non-skill tool outputs (keeping key facts); Stage 2 compacts oldest assistant text
 * and tool arguments; Stage 3 compacts protected skill_read outputs; Stage 4 drops the key facts of every compacted tool
 * output (header only, ~50 B each) when the summaries themselves still exceed the budget. Every stage is deterministic.
 */
export function compactIntraTurn(request: ModelRequest, protectedIds: ReadonlySet<MessageId>, budget: ContextBudget,
  fits: Fits): ModelRequest | undefined {
  const skills = protectedSkillIndices(request.messages, protectedIds);
  const stage1Indices = compactableToolIndices(request.messages, protectedIds, index => !skills.has(index));
  const stage1 = binaryCompact(request, stage1Indices, budget, fits);
  if (stage1.fitted) return stage1.request;
  const stage2 = binaryCompact(stage1.request, compactableAssistantIndices(stage1.request.messages, protectedIds), budget, fits);
  if (stage2.fitted) return stage2.request;
  const stage3Indices = compactableToolIndices(stage2.request.messages, protectedIds, index => skills.has(index));
  const stage3 = binaryCompact(stage2.request, stage3Indices, budget, fits);
  if (stage3.fitted) return stage3.request;
  const stage4 = headerOnlyStage(request.messages, stage3.request, [...stage1Indices, ...stage3Indices], budget, fits);
  return stage4.fitted ? stage4.request : undefined;
}
