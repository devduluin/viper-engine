import type { ConversationId, RunId, MessageId } from '../identity/ids.js';
import type { IntraTurnMode } from './retention.js';

export type IntraTurnCompaction = readonly [MessageId, IntraTurnMode];
export const TOOL_RECALL_REASONS = ['matched_records', 'incomplete_records', 'no_matching_records', 'target_already_lower'] as const;
export interface ToolRecallReport {
  readonly reason: typeof TOOL_RECALL_REASONS[number];
  readonly targetTokens: number;
}

/** A bounded view of immutable history, never a replacement for execution/approval evidence. */
export interface ContextCheckpoint {
  readonly version: 1 | 2 | 3 | 4; readonly conversationId: ConversationId; readonly runId: RunId;
  readonly preserveFromMessageId: MessageId; readonly coveredMessages: number;
  readonly sourceDigest: string; readonly excerpt: string;
  /** Run whose identity the digest is bound to when this context was inherited; absent = `runId`. Keeps the summary byte-identical. */
  readonly sourceRunId?: RunId;
  /** Rendering decisions for active-turn messages. The original history remains authoritative. */
  readonly intraTurn?: readonly IntraTurnCompaction[];
  readonly report: ContextReport;
}
export interface ContextReport {
  readonly inputMessages: number; readonly selectedMessages: number; readonly omittedMessages: number;
  readonly beforeTokens: number; readonly afterTokens: number; readonly inputBytes: number;
  readonly approximate: true; readonly hasUnpricedMedia: boolean; readonly excludesProviderFraming: true;
  readonly toolRecall?: ToolRecallReport;
}
