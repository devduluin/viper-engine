import type { JsonObject, JsonValue } from '../../contracts/messages/json.js';
import type { McpToolOutcome } from '../../contracts/mcp/outcome.js';

/**
 * What a tool server states about its own call, read from the result's `_meta["viper/recovery"]`:
 * - `notExecuted`: the server refused the call before running anything, so the failure had no effect;
 * - `checks`: opaque IDs of the verifications (tests, build, lint) this call ran and whose verdict its status reports.
 * It only affects how failures of that same server are counted (see outcome.ts); malformed evidence is ignored.
 */
export interface RecoveryEvidence {
  readonly notExecuted?: true;
  readonly checks?: readonly string[];
}

const META_KEY = 'viper/recovery';
const MAX_CHECKS = 32;
const MAX_ID_LENGTH = 128;

function isObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkIds(value: JsonValue | undefined): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHECKS) return undefined;
  const ids = value.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH);
  // One unreadable ID means part of the verdict is unknown: drop all of it rather than recover on half the evidence.
  return ids.length === value.length ? Object.freeze(ids) : undefined;
}

export function parseRecoveryEvidence(value: JsonValue | undefined): RecoveryEvidence | undefined {
  if (!isObject(value)) return undefined;
  const checks = checkIds(value['checks']);
  if (value['notExecuted'] !== true && checks === undefined) return undefined;
  return Object.freeze({ ...(value['notExecuted'] === true ? { notExecuted: true as const } : {}), ...(checks === undefined ? {} : { checks }) });
}

export function recoveryEvidence(outcome: McpToolOutcome): RecoveryEvidence | undefined {
  const envelope = outcome.privateMeta?.['envelope'];
  const meta = isObject(envelope) ? envelope['_meta'] : undefined;
  return isObject(meta) ? parseRecoveryEvidence(meta[META_KEY]) : undefined;
}
