import type { BetaCacheControlEphemeral, BetaMessageParam, BetaTextBlockParam, BetaToolUnion } from '@anthropic-ai/sdk/resources/beta/messages/messages';

/** Prompt caching (X02). Absent = off: the request is byte-identical to the uncached form. */
export interface PromptCacheSettings {
  /** 5m for agent loops (calls well under 5 minutes apart); 1h only when measured gaps justify the 2x write. */
  readonly ttl: '5m' | '1h';
}

export interface CachedPrefix<T extends BetaToolUnion> {
  readonly system?: string | BetaTextBlockParam[];
  readonly tools?: T[];
  readonly cache_control?: BetaCacheControlEphemeral;
}

/**
 * Render order is tools -> system -> messages. Breakpoints (3 of the 4 allowed here; the 4th is the history anchor below):
 * - the last tool: tools alone stay cached when any system text changes (tools are the largest stable part);
 * - the first system block: hosts put their static prompt first and per-run text (date, model, topics) in later blocks,
 *   which therefore carry no marker and never invalidate the stable prefix;
 * - the top-level automatic breakpoint caches the growing tail (history, tool results).
 * Every marker uses the same TTL, so the "longer TTL first" rule always holds.
 */
function toolMarkerIndex(length: number, stableToolCount: number | undefined): number {
  if (stableToolCount !== undefined && stableToolCount >= 1 && stableToolCount <= length) return stableToolCount - 1;
  return length - 1;
}

export function cachedPrefix<T extends BetaToolUnion>(
  system: readonly string[], tools: readonly T[], cache: PromptCacheSettings | undefined, stableToolCount?: number,
): CachedPrefix<T> {
  const plain: CachedPrefix<T> = {
    ...(system.length === 0 ? {} : { system: system.join('\n\n') }),
    ...(tools.length === 0 ? {} : { tools: [...tools] }),
  };
  if (cache === undefined) return plain;
  const marker: BetaCacheControlEphemeral = { type: 'ephemeral', ttl: cache.ttl };
  const mark = toolMarkerIndex(tools.length, stableToolCount);
  return {
    ...(tools.length === 0 ? {} : { tools: tools.map((tool, index) => (index === mark ? { ...tool, cache_control: marker } : tool)) }),
    ...(system.length === 0 ? {} : { system: system.map((text, index): BetaTextBlockParam =>
      (index === 0 ? { type: 'text', text, cache_control: marker } : { type: 'text', text })) }),
    cache_control: marker,
  };
}

/** Blocks between anchor positions; below the provider's 20-block lookback, so a moved anchor still finds the previous one. */
export const ANCHOR_STEP_BLOCKS = 16;
/** The anchor stays at least this many blocks behind the end: rewrites in the newest turns never invalidate it. */
export const ANCHOR_LAG_BLOCKS = 16;
const UNMARKABLE = new Set(['thinking', 'redacted_thinking']);

/**
 * History anchor (the 4th breakpoint). The automatic breakpoint only finds a cache entry within 20 blocks before the end. When
 * a recent message changes (an older image projected to a note, an updated tool result), the nearest valid entry is usually
 * further back, and the request fell back to the system breakpoint: measured 2026-11-30 on Sonnet, a change in the last 10%
 * of the history rewrote ~88k tokens instead of ~9k. The anchor sits on a block boundary that moves only in
 * ANCHOR_STEP_BLOCKS jumps, so it is cached once and read by every later request whose change lies after it.
 */
const blockCount = (message: BetaMessageParam) => (Array.isArray(message.content) ? message.content.length : 1);

/** Last markable block (message, block) strictly before block number `target`, counting blocks across messages. */
function anchorBlock(messages: readonly BetaMessageParam[], target: number): { message: number; block: number } | undefined {
  let seen = 0;
  let found: { message: number; block: number } | undefined;
  for (const [index, message] of messages.entries()) {
    if (seen >= target) break;
    const blocks = Array.isArray(message.content) ? message.content : [];
    blocks.slice(0, target - seen).forEach((block, position) => { if (!UNMARKABLE.has(block.type)) found = { message: index, block: position }; });
    seen += blockCount(message);
  }
  return found;
}

export function anchorHistory(messages: readonly BetaMessageParam[], cache: PromptCacheSettings | undefined): BetaMessageParam[] {
  const copy = [...messages];
  if (cache === undefined) return copy;
  const total = copy.reduce((sum, message) => sum + blockCount(message), 0);
  const target = Math.floor((total - ANCHOR_LAG_BLOCKS) / ANCHOR_STEP_BLOCKS) * ANCHOR_STEP_BLOCKS;
  const found = target < ANCHOR_STEP_BLOCKS ? undefined : anchorBlock(copy, target);
  if (found === undefined) return copy;
  const message = copy[found.message]!;
  const blocks = [...(message.content as readonly { type: string }[])] as Record<string, unknown>[];
  blocks[found.block] = { ...blocks[found.block]!, cache_control: { type: 'ephemeral', ttl: cache.ttl } };
  copy[found.message] = { ...message, content: blocks } as unknown as BetaMessageParam;
  return copy;
}
