import type { ContextBudget } from '../../contracts/context/budget.js';
import type { MessageId } from '../../contracts/identity/ids.js';
import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from '../../contracts/messages/message.js';
import type { ModelRequest } from '../../contracts/models/gateway.js';

const encoder = new TextEncoder();
const COMPACTED_ARGS = Object.freeze({ _compacted: true });
const COMPACTED_TEXT_BLOCK = Object.freeze({ type: 'text' as const, text: '[Assistant text compacted]' });
const MAX_KEY_LINES = 6;
const MAX_FACT_LINE_CHARS = 140;
const MAX_HEAD_CHARS = 240;
const MAX_SCAN_HEAD_CHARS = 32_768;
const MAX_SCAN_TAIL_CHARS = 16_384;
const MAX_PROTECTED_SKILLS = 8;
const MIN_SUMMARY_OMITTED_BYTES = 2000;
const KEY_FACT_RE = /\.viper\/tmp\/|\b(?:FAILED|PARTIAL|REFUSED|ERROR|WARNING|STOP|DONE|OK|PASS|FAIL|exitCode)\b|\b\d{1,3}(?:\.\d{1,3}){3}\b|\b\d{3,}\b/i;

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function jsonLines(data: unknown): string {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return JSON.stringify(data).slice(0, MAX_SCAN_HEAD_CHARS);
  const lines: string[] = [];
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (value === undefined) continue;
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    const bounded = raw.length > 1000 ? `${raw.slice(0, 500)}\n${raw.slice(-500)}` : raw;
    lines.push(`${key}: ${bounded}`);
  }
  return lines.join('\n');
}

function rawContentText(message: ToolResultMessage): string {
  return message.content
    .map(block => (block.type === 'text' ? block.text : block.type === 'json' ? jsonLines(block.data) : `[${block.type}]`))
    .join('\n');
}

function boundedScanWindow(raw: string): string {
  if (raw.length <= MAX_SCAN_HEAD_CHARS + MAX_SCAN_TAIL_CHARS) return raw;
  return `${raw.slice(0, MAX_SCAN_HEAD_CHARS)}\n${raw.slice(-MAX_SCAN_TAIL_CHARS)}`;
}

function extractKeyFacts(raw: string): string {
  const lines = boundedScanWindow(raw).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const picked: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (!KEY_FACT_RE.test(line)) continue;
    const clipped = line.length > MAX_FACT_LINE_CHARS ? `${line.slice(0, MAX_FACT_LINE_CHARS - 1)}…` : line;
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    picked.push(`- ${clipped}`);
    if (picked.length >= MAX_KEY_LINES) break;
  }
  const head = raw.slice(0, 2000).replace(/\s+/g, ' ').trim().slice(0, MAX_HEAD_CHARS);
  const parts = [...(picked.length ? ['Key facts:', ...picked] : []), ...(head ? [`Excerpt: ${head}`] : [])];
  return parts.join('\n');
}

function compactedToolMessage(message: ToolResultMessage): ToolResultMessage {
  const omitted = jsonBytes(message.content);
  const header = `[Tool output compacted (${omitted} bytes omitted)]`;
  const summary = omitted > MIN_SUMMARY_OMITTED_BYTES ? extractKeyFacts(rawContentText(message)) : '';
  const candidate = summary ? `${header}\n${summary}` : header;
  const text = jsonBytes([{ type: 'text', text: candidate }]) < omitted ? candidate : header;
  return Object.freeze({ ...message, content: Object.freeze([Object.freeze({ type: 'text' as const, text })]) });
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

/** Keeps the latest reads of active skills intact during Stages 1-2 unless an extreme budget overflow hits Stage 3. */
function protectedSkillIndices(messages: readonly Message[]): ReadonlySet<number> {
  const callNames = new Map<string, string>();
  const skillMsgIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) callNames.set(call.id, call.name);
      continue;
    }
    if (message.role === 'tool' && isSkillReadTool(callNames.get(message.toolCallId) ?? '')) {
      skillMsgIndices.push(i);
    }
  }
  return new Set(skillMsgIndices.slice(-MAX_PROTECTED_SKILLS));
}

function compactableToolIndices(
  messages: readonly Message[],
  protectedIds: ReadonlySet<MessageId>,
  skipIndices: ReadonlySet<number>,
): readonly number[] {
  const indices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== 'tool' || message.outcome === 'unknown' || !protectedIds.has(message.id) || skipIndices.has(i)) continue;
    if (jsonBytes(message.content) > jsonBytes(compactedToolMessage(message).content)) indices.push(i);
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

function applyCompaction(messages: readonly Message[], indices: readonly number[], count: number): readonly Message[] {
  const targets = new Set(indices.slice(0, count));
  return Object.freeze(messages.map((message, index) => (targets.has(index) ? compactMessage(message) : message)));
}

function binaryCompact(
  request: ModelRequest,
  indices: readonly number[],
  budget: ContextBudget,
  fits: (candidate: ModelRequest, budget: ContextBudget) => boolean,
): { readonly request: ModelRequest; readonly fitted: boolean } {
  if (indices.length === 0) return { request, fitted: false };
  const maxRequest: ModelRequest = { ...request, messages: applyCompaction(request.messages, indices, indices.length) };
  if (!fits(maxRequest, budget)) return { request: maxRequest, fitted: false };
  let low = 1;
  let high = indices.length;
  let best = maxRequest;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const next: ModelRequest = { ...request, messages: applyCompaction(request.messages, indices, middle) };
    if (fits(next, budget)) { best = next; high = middle - 1; } else low = middle + 1;
  }
  return { request: best, fitted: true };
}

/**
 * Fallback compaction inside the active turn when inter-turn summarization alone still exceeds the context budget.
 * Stage 1 compacts oldest completed non-skill tool outputs (keeping key facts); Stage 2 compacts oldest assistant text
 * and tool arguments; Stage 3 compacts active skill_read outputs only when Stages 1-2 still exceed the budget.
 */
export function compactIntraTurn(
  request: ModelRequest,
  protectedIds: ReadonlySet<MessageId>,
  budget: ContextBudget,
  fits: (candidate: ModelRequest, budget: ContextBudget) => boolean,
): ModelRequest | undefined {
  const skills = protectedSkillIndices(request.messages);
  const stage1 = binaryCompact(request, compactableToolIndices(request.messages, protectedIds, skills), budget, fits);
  if (stage1.fitted) return stage1.request;
  const stage2 = binaryCompact(stage1.request, compactableAssistantIndices(stage1.request.messages, protectedIds), budget, fits);
  if (stage2.fitted) return stage2.request;
  const stage3Indices = [...skills].filter(idx => {
    const msg = stage2.request.messages[idx];
    return msg?.role === 'tool' && msg.outcome !== 'unknown' && protectedIds.has(msg.id);
  });
  const stage3 = binaryCompact(stage2.request, stage3Indices, budget, fits);
  return stage3.fitted ? stage3.request : undefined;
}
