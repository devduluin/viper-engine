import type { ToolCallReport } from '../execution/dispatch.js';
import type { RunStop } from './types.js';
import type { Message } from '../../contracts/messages/message.js';
import { UNVERIFIED } from './verification.js';
import { canonicalJson } from '../../shared/fingerprints/canonical-json.js';

export const BUDGET_CLOSING_NOTICE = 'token_budget_closing';
export const STEP_CLOSING_NOTICE = 'step_limit';
export type ClosingNotice = typeof BUDGET_CLOSING_NOTICE | typeof STEP_CLOSING_NOTICE | typeof UNVERIFIED;

function marker(block: Message['content'][number]): ClosingNotice | undefined {
  if (block.type !== 'json' || block.data === null || typeof block.data !== 'object' || !('viperRunNotice' in block.data)) return undefined;
  const notice = block.data.viperRunNotice;
  return notice === BUDGET_CLOSING_NOTICE || notice === STEP_CLOSING_NOTICE || notice === UNVERIFIED ? notice : undefined;
}

function closingNotice(answer: Message | undefined): ClosingNotice | undefined {
  if (answer?.role !== 'assistant' || answer.toolCalls !== undefined) return undefined;
  return answer.content.map(marker).find(notice => notice !== undefined);
}

/**
 * Failure codes that mean the tool refused the call before doing anything (bad input, missing target, wrong scope).
 * Only these can be recovered by a later success: a failure with a possible effect (unknown, timeout, transport, ...)
 * is never erased (review 2026-12-05: "write A failed, write B succeeded" must stay partial).
 */
const NO_EFFECT_CODES: ReadonlySet<string> = new Set(['missing_required', 'invalid_value', 'wrong_scope', 'ambiguous_reference', 'not_found']);

interface CallEvidence { readonly batch: number; readonly args: string }

function callIndex(history: readonly Message[]): ReadonlyMap<string, CallEvidence> {
  const calls = new Map<string, CallEvidence>();
  history.forEach((message, batch) => {
    if (message.role !== 'assistant' || message.toolCalls === undefined) return;
    for (const call of message.toolCalls) calls.set(call.id, { batch, args: canonicalJson(call.arguments) });
  });
  return calls;
}

function toolKey(report: ToolCallReport): string {
  return report.tool === undefined ? report.name : `${report.tool.serverId}\u0000${report.tool.name}`;
}

function recoveredByLater(report: ToolCallReport, later: ToolCallReport, calls: ReadonlyMap<string, CallEvidence>): boolean {
  if (later.status !== 'succeeded' || toolKey(later) !== toolKey(report)) return false;
  const failedCall = calls.get(report.id);
  const laterCall = calls.get(later.id);
  return failedCall !== undefined && laterCall !== undefined
    && laterCall.batch > failedCall.batch && laterCall.args === failedCall.args;
}

const READ_ONLY_RECOVERABLE: ReadonlySet<string> = new Set([...NO_EFFECT_CODES, 'unknown']);

function recoveredByLaterRead(report: ToolCallReport, later: readonly ToolCallReport[], calls: ReadonlyMap<string, CallEvidence>): boolean {
  if (report.readOnly !== true || report.failureCode === undefined || !READ_ONLY_RECOVERABLE.has(report.failureCode)) return false;
  const failedBatch = calls.get(report.id)?.batch;
  const server = report.tool?.serverId;
  if (failedBatch === undefined || server === undefined) return false;
  // Only a reaction counts: a read in the same batch was sent before the agent saw the failure. Only the same server's
  // reads count: readOnlyHint is the server's own claim, so another server's read cannot vouch for it.
  return later.some(item => {
    const batch = calls.get(item.id)?.batch;
    return item.status === 'succeeded' && item.readOnly === true && item.tool?.serverId === server
      && batch !== undefined && batch > failedBatch;
  });
}

/**
 * Recovery proven by the tool server itself (2026-12-23: 36 shell calls in 14 days were refused before running, and
 * "tests failed, code fixed, same tests passed" also ended partial). Only strictly later steps on the same server count:
 * - a call that was refused before running anything: any later success, i.e. the agent went on another way;
 * - a failed verification: every check it reported must pass later. A success without that check ID proves nothing
 *   (`npm test | tail` exits 0 while tests fail), so the server must not label such a call.
 */
function recoveredByEvidence(report: ToolCallReport, later: readonly ToolCallReport[], calls: ReadonlyMap<string, CallEvidence>): boolean {
  const failedBatch = calls.get(report.id)?.batch;
  const server = report.tool?.serverId;
  if (report.recovery === undefined || failedBatch === undefined || server === undefined) return false;
  const reactions = later.filter(item => item.status === 'succeeded' && item.tool?.serverId === server
    && (calls.get(item.id)?.batch ?? -1) > failedBatch);
  if (report.recovery.notExecuted === true) return reactions.length > 0;
  const passed = new Set(reactions.flatMap(item => item.recovery?.checks ?? []));
  return report.recovery.checks?.every(check => passed.has(check)) ?? false;
}

/**
 * Failed calls not recovered by the agent: a no-effect failure (see above) counts as recovered only when a
 * strictly later assistant step (not the same batch) succeeded with the same tool and exact canonical arguments.
 * A failed read-only call (readOnlyHint) is recovered once a read-only call succeeded in a strictly later step, i.e. as
 * a reaction to the failure, from the same MCP server (2026-12-22 bench: a guessed file path failed, a grep or another read found the data, and
 * the correct answer still ended `partial`). A read sent in the same batch as the failure does not count.
 * Failures of the environment (permission, authentication, connection, timeout, transport) are not covered by this.
 */
function unrecoveredFailures(reports: readonly ToolCallReport[], history: readonly Message[]): number {
  const calls = callIndex(history);
  let unrecovered = 0;
  reports.forEach((report, index) => {
    if (report.status !== 'failed') return;
    const later = reports.slice(index + 1);
    if (recoveredByLaterRead(report, later, calls) || recoveredByEvidence(report, later, calls)) return;
    const noEffect = report.failureCode !== undefined && NO_EFFECT_CODES.has(report.failureCode);
    if (!noEffect || !later.some(item => recoveredByLater(report, item, calls))) unrecovered += 1;
  });
  return unrecovered;
}

/**
 * Terminal status of a final answer from dispatched-call evidence, never from the answer text.
 * - any `unknown` outcome: `partial` (the run cannot claim completion; reconciliation is needed);
 * - a budget closing answer or unrecovered failures alongside successes: `partial`;
 * - only failures: `failed`, even if the model wrote a fluent final answer;
 * - failures that a later step retried with the same tool and arguments and succeeded: `completed` with
 *   `recovered_tool_failures` (the failed calls stay in the evidence; 2026-12-05: 45 of 85 partial runs were this);
 * - otherwise `completed`. Calls rejected before dispatch carry no side-effect evidence.
 */
export function finalAnswerStop(reports: readonly ToolCallReport[], answer?: Message, history: readonly Message[] = []): RunStop {
  const count = (status: ToolCallReport['status']) => reports.filter(report => report.status === status).length;
  const succeeded = count('succeeded');
  const failed = count('failed');
  if (count('unknown') > 0) return { status: 'partial', reason: 'unknown_outcome' };
  const closing = closingNotice(answer);
  if (closing !== undefined && closing !== UNVERIFIED) return { status: 'partial', reason: closing };
  if (failed > 0 && succeeded === 0) return { status: 'failed', reason: 'tool_failures' };
  if (closing === UNVERIFIED) return { status: 'partial', reason: closing };
  if (failed > 0) return unrecoveredFailures(reports, history) > 0
    ? { status: 'partial', reason: 'tool_failures' } : { status: 'completed', reason: 'recovered_tool_failures' };
  return { status: 'completed', reason: 'final_answer' };
}
