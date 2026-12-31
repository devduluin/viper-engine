import type { IntraTurnCompaction } from '../../contracts/context/checkpoint.js';
import type { IntraTurnMode } from '../../contracts/context/retention.js';
import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from '../../contracts/messages/message.js';
import { clipHead, extractKeyFacts, rawContentText } from './key-facts.js';
import { mediaSourceMessage } from './media.js';
import { jsonBytes, memoizedByMessage } from './memo.js';

const COMPACTED_TEXT_BLOCK = Object.freeze({ type: 'text' as const, text: '[Assistant text compacted]' });
const COMPACTED_TEXT_BYTES = jsonBytes([COMPACTED_TEXT_BLOCK]);
/** Inherited results up to this size stay whole on the soft target; an excerpt of a result this small would free too little. */
export const LEGACY_MIN_SUMMARY_BYTES = 2000;
/**
 * A result up to this size (a table's columns, a status, an id) is hardly larger than the header that would replace it, so it stays
 * whole unless the hard context limit itself is exceeded. Anything larger keeps its fact lines when compacted.
 * Replay of 5,261 stored calls (2026-12-31): small results still readable 68% -> 94%, results of 600-2000 bytes with nothing
 * left 41% -> 17%, effective input +3%. Keeping up to 800 or 1200 bytes whole cost +6% and +13%.
 */
export const SMALL_RESULT_BYTES = 600;
/** Fact lines an old result keeps when its full summary no longer fits; problem lines are picked first. */
const STUB_FACT_LINES = 2;
const renderings = new WeakMap<Message, { readonly source: Message; readonly mode: IntraTurnMode }>();
const bySource = new WeakMap<Message, Map<IntraTurnMode, Message>>();

export const renderingMode = (message: Message) => renderings.get(message)?.mode;
export const shrinksContent = (before: Message, after: Message) => jsonBytes(before.content) > jsonBytes(after.content);

function withText(message: ToolResultMessage, text: string): ToolResultMessage {
  return Object.freeze({ ...message, content: Object.freeze([Object.freeze({ type: 'text' as const, text })]) });
}

/** The prefix is consumed by the Pro host. Its byte count always describes the original result. */
const header = (message: ToolResultMessage) => `[Tool output compacted (${jsonBytes(message.content)} bytes omitted)]`;

const overflowPath = (raw: string) => raw.match(/\.viper\/tmp\/mcp-output-[a-z0-9-]+\.txt\b/i)?.[0];

const legacyHeader = memoizedByMessage((message: ToolResultMessage) => {
  const text = header(message);
  const overflow = overflowPath(rawContentText(message));
  return withText(message, overflow ? `${text}\nFull output: ${overflow}` : text);
});

function legacySummary(message: ToolResultMessage): ToolResultMessage {
  const bytes = jsonBytes(message.content);
  return headerWith(message, bytes > SMALL_RESULT_BYTES ? extractKeyFacts(rawContentText(message), bytes > LEGACY_MIN_SUMMARY_BYTES) : '');
}

function headerWithFacts(message: ToolResultMessage): ToolResultMessage {
  if (jsonBytes(message.content) <= SMALL_RESULT_BYTES) return legacyHeader(message);
  const raw = rawContentText(message);
  // The header already names the overflow file; a line repeating it would take one of the two places.
  const overflow = overflowPath(raw);
  const facts = overflow ? raw.split('\n').filter(line => !line.includes(overflow)).join('\n') : raw;
  return headerWith(message, extractKeyFacts(facts, false, STUB_FACT_LINES));
}

function headerWith(message: ToolResultMessage, summary: string): ToolResultMessage {
  const base = legacyHeader(message);
  if (!summary) return base;
  const text = (base.content[0] as { text: string }).text;
  const candidate = withText(message, `${text}\n${summary}`);
  return shrinksContent(message, candidate) ? candidate : base;
}

const WHOLE_ARGS = ['path', 'file', 'url', 'messageId', 'name', 'startLine', 'endLine', 'offset', 'limit'] as const;
/** What was run or searched. A long one keeps its start; the archived call still has all of it. */
const CLIPPED_ARGS = ['command', 'pattern', 'query', 'cwd'] as const;
const MAX_ARG_CHARS = 240;

function keepArgs(args: Readonly<Record<string, unknown>>, kept: Record<string, unknown>): void {
  for (const key of WHOLE_ARGS) {
    const value = args[key];
    if ((typeof value === 'string' && value.length <= MAX_ARG_CHARS) || (typeof value === 'number' && Number.isFinite(value))) kept[key] = value;
  }
  for (const key of CLIPPED_ARGS) {
    const value = args[key];
    if (typeof value === 'string') kept[key] = value.length <= MAX_ARG_CHARS ? value : `${clipHead(value, MAX_ARG_CHARS)}… [clipped]`;
  }
}

function compactedArgs(args: ToolCall['arguments']): ToolCall['arguments'] {
  const kept: Record<string, unknown> = { _compacted: true };
  keepArgs(args, kept);
  // A dispatcher call carries the real arguments one level down.
  const inner = args['arguments'];
  if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
    const nested: Record<string, unknown> = { _compacted: true };
    keepArgs(inner as Readonly<Record<string, unknown>>, nested);
    kept['arguments'] = Object.freeze(nested);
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
  switch (mode) {
    case 'summary': return legacySummary(message);
    case 'header_facts_v1': return headerWithFacts(message);
    case 'header': return legacyHeader(message);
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
  return mode === 'args_only_v1' ? mediaSourceMessage(source) : source;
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
