import type { ContentBlock } from '../../contracts/messages/content.js';
import type { Message } from '../../contracts/messages/message.js';
import type { ModelRequest } from '../../contracts/models/gateway.js';
import { countWords, isLatinText, type TextCounts } from '../../shared/tokens/estimator.js';
import { isMedia, MEDIA_BYTE_ALLOWANCE } from './media.js';

/**
 * Request size/token measurements built from per-message pieces. `prepareContext` measures many candidate requests per
 * step, and every one of them mostly consists of the same immutable messages. Serializing the whole request each time
 * made a step cost O(history); a message is now serialized once and the pieces are combined. The results are exactly
 * those of serializing the whole request (JSON text is compositional), pinned by tests/unit/context/metrics.test.ts.
 */

/** Counts of a text plus what is needed to join it with a neighbour without rescanning (word runs merge across a join). */
export interface TextStats extends TextCounts {
  readonly startsWithSpace: boolean;
  readonly endsWithSpace: boolean;
}

const encoder = new TextEncoder();
const EMPTY: TextStats = Object.freeze({ length: 0, words: 0, latin: true, startsWithSpace: false, endsWithSpace: false });

export function textStats(text: string): TextStats {
  if (text.length === 0) return EMPTY;
  return Object.freeze({ length: text.length, words: countWords(text), latin: isLatinText(text),
    startsWithSpace: /^\s/.test(text), endsWithSpace: /\s$/.test(text) });
}

/** Stats of `a` immediately followed by `b`. */
export function joinStats(a: TextStats, b: TextStats): TextStats {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const merged = !a.endsWithSpace && !b.startsWithSpace ? 1 : 0;
  return Object.freeze({ length: a.length + b.length, words: a.words + b.words - merged, latin: a.latin && b.latin,
    startsWithSpace: a.startsWithSpace, endsWithSpace: b.endsWithSpace });
}

const textProjection = (block: ContentBlock) => (isMedia(block) ? { type: block.type } : block);

interface MessageMetrics {
  /** Stats of the message as the token estimate serializes it (media reduced to its type). */
  readonly text: TextStats;
  readonly mediaBlocks: number;
  /** UTF-8 bytes of the message serialized with media sources elided, and how many sources that was. */
  readonly bytes: number;
  readonly mediaSources: number;
}

const metricsByMessage = new WeakMap<Message, MessageMetrics>();

/** Only immutable messages are cached; anything else is measured fresh every time. */
function immutable(message: Message): boolean {
  const toolCalls = (message as { readonly toolCalls?: object }).toolCalls;
  return Object.isFrozen(message) && Object.isFrozen(message.content) && (toolCalls === undefined || Object.isFrozen(toolCalls));
}

function elideMedia(counter: { media: number }) {
  return (_key: string, item: unknown): unknown => {
    if (item !== null && typeof item === 'object' && 'type' in item && (item.type === 'image' || item.type === 'audio') && 'source' in item) {
      counter.media++; return { type: item.type };
    }
    return item;
  };
}

function measureMessage(message: Message): MessageMetrics {
  const projected = JSON.stringify({ ...message, content: message.content.map(textProjection) });
  const counter = { media: 0 };
  const raw = JSON.stringify(message, elideMedia(counter));
  return { text: textStats(projected), mediaBlocks: message.content.filter(isMedia).length,
    bytes: encoder.encode(raw).byteLength, mediaSources: counter.media };
}

function metricsOf(message: Message): MessageMetrics {
  const cached = metricsByMessage.get(message);
  if (cached !== undefined) return cached;
  const metrics = measureMessage(message);
  if (immutable(message)) metricsByMessage.set(message, metrics);
  return metrics;
}

const usable = (messages: unknown): messages is readonly Message[] =>
  Array.isArray(messages) && messages.every(message => typeof message === 'object' && message !== null && Array.isArray((message as Message).content));

/** `measuredBytes(request)` without re-serializing messages seen before. */
export function measuredRequestBytes(request: ModelRequest): number {
  const messages: unknown = request.messages;
  if (!usable(messages)) return slowBytes(request);
  const counter = { media: 0 };
  const skeleton = JSON.stringify({ ...request, messages: [] }, elideMedia(counter));
  let bytes = encoder.encode(skeleton).byteLength + Math.max(0, messages.length - 1);
  let media = counter.media;
  for (const message of messages) { const metrics = metricsOf(message); bytes += metrics.bytes; media += metrics.mediaSources; }
  return bytes + media * MEDIA_BYTE_ALLOWANCE;
}

function slowBytes(value: unknown): number {
  const counter = { media: 0 };
  return encoder.encode(JSON.stringify(value, elideMedia(counter))).byteLength + counter.media * MEDIA_BYTE_ALLOWANCE;
}

const LITERAL = (text: string): TextStats => textStats(text);
const OPEN = LITERAL('{"messages":[');
const COMMA = LITERAL(',');
const CLOSE = LITERAL(']');
const END = LITERAL('}');
const NO_MESSAGES_OPEN = LITERAL('[');

function joinMessages(messages: readonly Message[]): { readonly stats: TextStats; readonly media: number } {
  let stats = EMPTY; let media = 0; let first = true;
  for (const message of messages) {
    const metrics = metricsOf(message);
    stats = joinStats(stats, first ? metrics.text : joinStats(COMMA, metrics.text)); first = false; media += metrics.mediaBlocks;
  }
  return { stats, media };
}

/** `estimateHistoryTokens` input: the stats of `JSON.stringify(messages.map(textProjection))` and its media count. */
export function historyTextStats(messages: readonly Message[]): { readonly stats: TextStats; readonly media: number } {
  const body = joinMessages(messages);
  return { stats: joinStats(joinStats(NO_MESSAGES_OPEN, body.stats), CLOSE), media: body.media };
}

interface Tail { readonly tools: unknown; readonly responseSchema: unknown; readonly stats: TextStats }
const tailByTools = new WeakMap<object, Tail>();

/** Stats of the `,"tools":…,"responseSchema":…` part (empty when neither serializes). Cached for immutable tool lists. */
const immutableTail = ({ tools, responseSchema }: ModelRequest): boolean => typeof tools === 'object' && tools !== null
  && Object.isFrozen(tools) && tools.every(Object.isFrozen) && (responseSchema === undefined || Object.isFrozen(responseSchema));

function tailStats(request: ModelRequest): TextStats {
  const { tools, responseSchema } = request;
  const cacheable = immutableTail(request);
  if (cacheable) {
    const cached = tailByTools.get(tools);
    if (cached !== undefined && cached.responseSchema === responseSchema) return cached.stats;
  }
  const inner = JSON.stringify({ tools, responseSchema });
  const stats = inner === '{}' ? EMPTY : joinStats(COMMA, textStats(inner.slice(1, -1)));
  if (cacheable) tailByTools.set(tools, { tools, responseSchema, stats });
  return stats;
}

/** Stats of `JSON.stringify({ messages: projected, tools, responseSchema })` and the media block count. */
export function requestTextStats(request: ModelRequest): { readonly stats: TextStats; readonly media: number } | undefined {
  const messages: unknown = request.messages;
  if (!usable(messages)) return undefined;
  const body = joinMessages(messages);
  const stats = joinStats(joinStats(joinStats(joinStats(OPEN, body.stats), CLOSE), tailStats(request)), END);
  return { stats, media: body.media };
}
