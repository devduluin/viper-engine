import { parseJsonObject } from '../messages/json.js';
import { parseId } from '../identity/ids.js';
import type { ContextCheckpoint, ContextReport, IntraTurnCompaction } from './checkpoint.js';
import { TOOL_RECALL_REASONS } from './checkpoint.js';
import { isIntraTurnMode } from './retention.js';

function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid context counter'); return value;
}
function report(value: unknown): ContextReport {
  const row = parseJsonObject(value);
  if (row['approximate'] !== true || row['excludesProviderFraming'] !== true || typeof row['hasUnpricedMedia'] !== 'boolean') throw new Error('Invalid context estimate');
  const recall = row['toolRecall'] === undefined ? undefined : parseJsonObject(row['toolRecall']);
  const reason = TOOL_RECALL_REASONS.find(item => item === recall?.['reason']);
  if (recall !== undefined && reason === undefined) throw new Error('Invalid tool recall reason');
  return { inputMessages: integer(row['inputMessages']), selectedMessages: integer(row['selectedMessages']), omittedMessages: integer(row['omittedMessages']),
    beforeTokens: integer(row['beforeTokens']), afterTokens: integer(row['afterTokens']), inputBytes: integer(row['inputBytes']),
    ...(recall === undefined || reason === undefined ? {} : { toolRecall: Object.freeze({ reason, targetTokens: integer(recall['targetTokens']) }) }),
    approximate: true, excludesProviderFraming: true, hasUnpricedMedia: row['hasUnpricedMedia'] };
}
const KNOWN_VERSIONS: ReadonlySet<number> = new Set([1, 2, 3, 4]);

/** Persisted versions this build can still validate and resume. A stored checkpoint keeps whatever version wrote it,
 * so one this build no longer supports (v5 labelled facts, closed) fails validation instead of silently resuming. */
export type CheckpointVersion = 1 | 2 | 3 | 4;

function isKnownVersion(value: unknown): value is CheckpointVersion {
  return typeof value === 'number' && KNOWN_VERSIONS.has(value);
}

export function parseContextCheckpoint(value: unknown): ContextCheckpoint {
  const row = parseJsonObject(value);
  if (!isKnownVersion(row['version']) || typeof row['sourceDigest'] !== 'string' || !/^[a-f0-9]{64}$/.test(row['sourceDigest'])) throw new Error('Invalid context checkpoint');
  if (typeof row['excerpt'] !== 'string' || new TextEncoder().encode(row['excerpt']).byteLength > 65536) throw new Error('Invalid context excerpt');
  return Object.freeze({ version: row['version'], conversationId: parseId('conversation', row['conversationId']), runId: parseId('run', row['runId']),
    preserveFromMessageId: parseId('message', row['preserveFromMessageId']), coveredMessages: integer(row['coveredMessages']),
    sourceDigest: row['sourceDigest'], excerpt: row['excerpt'], report: Object.freeze(report(row['report'])),
    ...(row['sourceRunId'] === undefined ? {} : { sourceRunId: parseId('run', row['sourceRunId']) }),
    ...(row['intraTurn'] === undefined ? {} : { intraTurn: intraTurn(row['intraTurn']) }) });
}

function intraTurn(value: unknown): readonly IntraTurnCompaction[] {
  if (!Array.isArray(value)) throw new Error('Invalid intra-turn compaction plan');
  const seen = new Set<string>();
  return Object.freeze(value.map((entry): IntraTurnCompaction => {
    if (!Array.isArray(entry) || entry.length !== 2 || !isIntraTurnMode(entry[1])) {
      throw new Error('Invalid intra-turn compaction entry');
    }
    const id = parseId('message', entry[0]);
    if (seen.has(id)) throw new Error('Duplicate intra-turn compaction entry');
    seen.add(id);
    return Object.freeze([id, entry[1]] as const);
  }));
}
