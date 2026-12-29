import { parseJsonObject } from '../../contracts/messages/json.js';
import { parseContinuation } from './continuation.js';
import type { ModelRecoveryState, RecoveryNoticeId } from './types.js';

/** The persisted form of a recovery episode: its transient instructions by ID and its strict parser. */
export const MAX_BOOST = 4;

const OUTPUT_NOTICE = 'Your previous response was cut off because it exceeded the output token limit, so nothing of it was kept. '
  + 'Do not repeat it in one piece. Split the work: write large files in several smaller steps (create the file with the '
  + 'first part, then append or edit the next parts), keep tool arguments short, and summarize instead of quoting long text.';
const INVALID_NOTICE = 'Your previous response could not be used (it was malformed or incomplete, possibly cut off). '
  + 'Answer again with smaller, complete tool calls or a plain answer.';

const RECOVERY_KEYS = new Set(['outputRetries', 'invalidRetries', 'transientRetries', 'boost', 'notice', 'outcome']);
/** No retries used. */
export const FRESH: ModelRecoveryState = Object.freeze({ outputRetries: 0, invalidRetries: 0, transientRetries: 0, boost: 1 });
/** The persisted ID selects the instruction; its text lives only in code, so a stored state cannot inject text. */
export const NOTICE_TEXT: Readonly<Record<RecoveryNoticeId, string>> = Object.freeze({
  output_limit: OUTPUT_NOTICE,
  invalid_response: INVALID_NOTICE,
});
/** Engine 15d225f5 persisted the full text; map it so runs stored by that build still resume with their notice. */
const LEGACY_NOTICE_IDS: ReadonlyMap<string, RecoveryNoticeId> = new Map([
  [OUTPUT_NOTICE, 'output_limit'], [INVALID_NOTICE, 'invalid_response'],
]);

function isNoticeId(value: string): value is RecoveryNoticeId {
  return Object.hasOwn(NOTICE_TEXT, value);
}

/**
 * Unknown notices (a reworded legacy text, an ID from a newer build) are dropped instead of failing the resume: the
 * notice is advisory, the counters that bound the retries are kept. Non-string values are still corruption.
 */
function parseNotice(value: unknown): RecoveryNoticeId | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('Invalid recovery notice');
  return isNoticeId(value) ? value : LEGACY_NOTICE_IDS.get(value);
}

function nonNegativeCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid recovery count');
  return value;
}

/** Validates persisted recovery state; rejects unknown keys or forged transient instructions. */
export function parseRecoveryState(value: unknown): ModelRecoveryState {
  const input = parseJsonObject(value);
  if (Object.keys(input).some(key => !RECOVERY_KEYS.has(key))) throw new Error('Unexpected recovery state field');
  const boost = nonNegativeCount(input['boost']);
  if (boost < 1 || boost > MAX_BOOST) throw new Error('Invalid recovery boost');
  const notice = parseNotice(input['notice']);
  return Object.freeze({
    outputRetries: nonNegativeCount(input['outputRetries']),
    invalidRetries: nonNegativeCount(input['invalidRetries']),
    transientRetries: nonNegativeCount(input['transientRetries']),
    boost,
    ...(notice === undefined ? {} : { notice }),
    ...(input['outcome'] === undefined ? {} : { outcome: parseContinuation(input['outcome']) }),
  });
}
