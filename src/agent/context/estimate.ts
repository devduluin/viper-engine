import type { ContentBlock } from '../../contracts/messages/content.js';
import type { ModelRequest } from '../../contracts/models/gateway.js';
import { estimateTextTokens, estimateTokensFromCounts } from '../../shared/tokens/estimator.js';
import { isMedia, MEDIA_TOKEN_ALLOWANCE } from './media.js';
import { historyTextStats, requestTextStats } from './metrics.js';

export interface ContextTextEstimate {
  readonly tokens: number;
  readonly approximate: true;
  readonly hasUnpricedMedia: boolean;
  readonly excludesProviderFraming: true;
}

/** Text/schema preflight; each media block adds a fixed allowance (provider framing still excluded). */
export function estimateContextText(request: ModelRequest): ContextTextEstimate {
  // Per-message pieces are measured once (see metrics.ts); the result equals estimating the whole serialized request.
  const measured = requestTextStats(request);
  const text_ = measured !== undefined ? estimateTokensFromCounts(measured.stats)
    : estimateTextTokens(JSON.stringify({ messages: textMessages(request.messages), tools: request.tools, responseSchema: request.responseSchema }));
  const media = measured?.media ?? request.messages.reduce((count, message) => count + message.content.filter(isMedia).length, 0);
  return Object.freeze({
    ...text_, tokens: text_.tokens + media * MEDIA_TOKEN_ALLOWANCE,
    hasUnpricedMedia: media > 0,
    excludesProviderFraming: true,
  });
}

function textMessages(messages: ModelRequest['messages']) {
  return messages.map(message => ({ ...message, content: message.content.map(textProjection) }));
}

export function estimateHistoryTokens(messages: ModelRequest['messages']): number {
  const { stats, media } = historyTextStats(messages);
  return estimateTokensFromCounts(stats).tokens + media * MEDIA_TOKEN_ALLOWANCE;
}

function textProjection(block: ContentBlock) {
  return isMedia(block) ? { type: block.type } : block;
}
