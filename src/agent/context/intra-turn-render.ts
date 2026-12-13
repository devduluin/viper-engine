import type { IntraTurnCompaction } from '../../contracts/context/checkpoint.js';
import { isToolFactProfile, TOOL_FACT_PROFILES, type IntraTurnMode, type ToolFactProfile } from '../../contracts/context/retention.js';
import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from '../../contracts/messages/message.js';
import { extractKeyFacts, rawContentText } from './key-facts.js';
import { collectRetainedFacts } from './key-facts-retention.js';
import { mediaSourceMessage } from './media.js';
import { jsonBytes, memoizedByMessage } from './memo.js';

const COMPACTED_TEXT_BLOCK = Object.freeze({ type: 'text' as const, text: '[Assistant text compacted]' });
const COMPACTED_TEXT_BYTES = jsonBytes([COMPACTED_TEXT_BLOCK]);
export const LEGACY_MIN_SUMMARY_BYTES = 2000;
const MAX_FACT_SUMMARY_BYTES = 1536;
const MAX_MICRO_BYTES = 256;
export const MAX_MICRO_FACT_BYTES = 2048;
const renderings = new WeakMap<Message, { readonly source: Message; readonly mode: IntraTurnMode }>();
const bySource = new WeakMap<Message, Map<IntraTurnMode, Message>>();

export const renderingMode = (message: Message) => renderings.get(message)?.mode;
export const shrinksContent = (before: Message, after: Message) => jsonBytes(before.content) > jsonBytes(after.content);

function withText(message: ToolResultMessage, text: string): ToolResultMessage {
  return Object.freeze({ ...message, content: Object.freeze([Object.freeze({ type: 'text' as const, text })]) });
}

/** The prefix is consumed by the Pro host. Its byte count always describes the original result. */
const header = (message: ToolResultMessage) => `[Tool output compacted (${jsonBytes(message.content)} bytes omitted)]`;

const legacyHeader = memoizedByMessage((message: ToolResultMessage) => {
  const text = header(message);
  const overflow = rawContentText(message).match(/\.viper\/tmp\/mcp-output-[a-z0-9-]+\.txt\b/i)?.[0];
  return withText(message, overflow ? `${text}\nFull output: ${overflow}` : text);
});

function legacySummary(message: ToolResultMessage): ToolResultMessage {
  const base = legacyHeader(message);
  const summary = jsonBytes(message.content) > LEGACY_MIN_SUMMARY_BYTES ? extractKeyFacts(rawContentText(message)) : '';
  if (!summary) return base;
  const text = (base.content[0] as { text: string }).text;
  const candidate = withText(message, `${text}\n${summary}`);
  return shrinksContent(message, candidate) ? candidate : base;
}

const archiveHeader = (message: ToolResultMessage) => `${header(message)}\nSource messageId: ${message.id}`;

function factSummary(message: ToolResultMessage, profile: ToolFactProfile): ToolResultMessage {
  const { lines, minimumBytes } = TOOL_FACT_PROFILES[profile];
  const original = jsonBytes(message.content);
  let text = archiveHeader(message);
  if (original < minimumBytes) return withText(message, text);
  const { ranked, excerpt } = collectRetainedFacts(message);
  const byteLimit = Math.min(MAX_FACT_SUMMARY_BYTES, original - 1);
  let selected = 0;
  for (const fact of ranked) {
    const next = `${text}\n- ${fact.line}`;
    if (jsonBytes([{ type: 'text', text: next }]) > byteLimit) continue;
    text = next;
    if (++selected >= lines) break;
  }
  const next = `${text}\nExcerpt: ${excerpt}`;
  if (selected === 0 && excerpt && original > LEGACY_MIN_SUMMARY_BYTES && jsonBytes([{ type: 'text', text: next }]) <= byteLimit) {
    text = next;
  }
  return withText(message, text);
}

function microSummary(message: ToolResultMessage): ToolResultMessage {
  const base = archiveHeader(message);
  const { ranked } = collectRetainedFacts(message);
  const fits = (line: string) => jsonBytes([{ type: 'text', text: `${base}\n- ${line}` }]) <= MAX_MICRO_BYTES;
  const scalar = ranked.find(fact => fact.scalar && fact.priority === 3 && fits(fact.line))
    ?? ranked.find(fact => fact.scalar && fits(fact.line));
  return withText(message, scalar ? `${base}\n- ${scalar.line}` : base);
}

function compactedArgs(args: ToolCall['arguments']): ToolCall['arguments'] {
  const kept: Record<string, unknown> = { _compacted: true };
  for (const key of ['path', 'startLine', 'endLine', 'offset', 'limit'] as const) {
    const value = args[key];
    if ((typeof value === 'string' && value.length <= 240) || (typeof value === 'number' && Number.isFinite(value))) kept[key] = value;
  }
  return Object.freeze(kept) as ToolCall['arguments'];
}

function compactedCall(call: ToolCall): ToolCall {
  const compact = compactedArgs(call.arguments);
  return jsonBytes(call.arguments) > jsonBytes(compact) ? Object.freeze({ ...call, arguments: compact }) : call;
}

function compactedAssistant(message: AssistantMessage, argsOnly: boolean): AssistantMessage {
  const content = !argsOnly && message.content.length > 0 && jsonBytes(message.content) > COMPACTED_TEXT_BYTES
    ? Object.freeze([COMPACTED_TEXT_BLOCK]) : message.content;
  const toolCalls = message.toolCalls ? Object.freeze(message.toolCalls.map(compactedCall)) : undefined;
  return Object.freeze(toolCalls ? { ...message, content, toolCalls } : { ...message, content });
}

function renderTool(message: ToolResultMessage, mode: IntraTurnMode): ToolResultMessage {
  if (isToolFactProfile(mode)) return factSummary(message, mode);
  switch (mode) {
    case 'summary': return legacySummary(message);
    case 'header': return legacyHeader(message);
    case 'header_v1': return withText(message, archiveHeader(message));
    case 'micro_v1': return microSummary(message);
    default: return message;
  }
}

function buildRendering(message: Message, mode: IntraTurnMode): Message {
  if (message.role === 'tool') return renderTool(message, mode);
  if (message.role === 'assistant' && (mode === 'summary' || mode === 'args_only_v1')) {
    return compactedAssistant(message, mode === 'args_only_v1');
  }
  return message;
}

/** Rebuild a versioned view from the original, never from an already truncated rendering. */
export function renderMessage(message: Message, mode: IntraTurnMode): Message {
  const source = renderings.get(message)?.source ?? message;
  const original = originalForMode(source, mode);
  const cache = stableByMode(original);
  const output = cache?.get(mode) ?? buildUsefulRendering(original, mode);
  cache?.set(mode, output);
  return output === original ? source : output;
}

function originalForMode(source: Message, mode: IntraTurnMode): Message {
  return mode === 'summary' || mode === 'header' ? source : mediaSourceMessage(source);
}

function buildUsefulRendering(original: Message, mode: IntraTurnMode): Message {
  const rendered = buildRendering(original, mode);
  const useful = jsonBytes(rendered) < jsonBytes(original) || mode === 'args_only_v1' && rendered !== original;
  if (!useful) return original;
  renderings.set(rendered, { source: original, mode });
  return rendered;
}

function stableByMode(original: Message) {
  if (!Object.isFrozen(original) || !Object.isFrozen(original.content)) return undefined;
  const cached = bySource.get(original);
  if (cached !== undefined) return cached;
  const cache = new Map<IntraTurnMode, Message>();
  bySource.set(original, cache);
  return cache;
}

export function microFactBytes(source: Message): number {
  const stub = renderMessage(source, 'micro_v1');
  if (renderingMode(stub) !== 'micro_v1') return 0;
  return Math.max(0, jsonBytes(stub.content) - jsonBytes(renderMessage(source, 'header_v1').content));
}

export function replayIntraTurn(entries: readonly IntraTurnCompaction[] = []) {
  const modes = new Map(entries);
  return (messages: readonly Message[]): readonly Message[] => modes.size === 0 ? messages : messages.map(message => {
    const mode = modes.get(message.id);
    return mode === undefined ? message : renderMessage(message, mode);
  });
}

export function intraTurnPlan(messages: readonly Message[], history: readonly Message[]): readonly IntraTurnCompaction[] {
  const canonicalIds = new Set(history.map(message => message.id));
  return messages.flatMap(message => {
    const mode = renderingMode(message);
    return mode !== undefined && canonicalIds.has(message.id) ? [[message.id, mode] as const] : [];
  });
}
