import type { ToolCallReport } from '../execution/dispatch.js';
import type { RunStop } from './types.js';
import type { Message } from '../../contracts/messages/message.js';

export const BUDGET_CLOSING_NOTICE = 'token_budget_closing';
export const STEP_CLOSING_NOTICE = 'step_limit';
export type ClosingNotice = typeof BUDGET_CLOSING_NOTICE | typeof STEP_CLOSING_NOTICE;

function marker(block: Message['content'][number]): ClosingNotice | undefined {
  if (block.type !== 'json' || block.data === null || typeof block.data !== 'object' || !('viperRunNotice' in block.data)) return undefined;
  const notice = block.data.viperRunNotice;
  return notice === BUDGET_CLOSING_NOTICE || notice === STEP_CLOSING_NOTICE ? notice : undefined;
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

/**
 * Failed calls not recovered by the agent: a no-effect failure (see above) counts as recovered when the same tool
 * (server + name when known) later succeeded. Identity ignores arguments: a corrected retry has different arguments.
 */
function unrecoveredFailures(reports: readonly ToolCallReport[]): number {
  const key = (report: ToolCallReport) => report.tool === undefined ? report.name : `${report.tool.serverId}\u0000${report.tool.name}`;
  let unrecovered = 0;
  reports.forEach((report, index) => {
    if (report.status !== 'failed') return;
    const noEffect = report.failureCode !== undefined && NO_EFFECT_CODES.has(report.failureCode);
    if (!noEffect || !reports.slice(index + 1).some(later => later.status === 'succeeded' && key(later) === key(report))) unrecovered += 1;
  });
  return unrecovered;
}

/**
 * Terminal status of a final answer from dispatched-call evidence, never from the answer text.
 * - any `unknown` outcome: `partial` (the run cannot claim completion; reconciliation is needed);
 * - a budget closing answer or unrecovered failures alongside successes: `partial`;
 * - only failures: `failed`, even if the model wrote a fluent final answer;
 * - failures that the same tool later retried successfully: `completed` with the explicit reason
 *   `recovered_tool_failures` (the failed calls stay in the evidence; 2026-12-05: 45 of 85 partial runs were this);
 * - otherwise `completed`. Calls rejected before dispatch carry no side-effect evidence.
 */
export function finalAnswerStop(reports: readonly ToolCallReport[], answer?: Message): RunStop {
  const count = (status: ToolCallReport['status']) => reports.filter(report => report.status === status).length;
  const succeeded = count('succeeded');
  const failed = count('failed');
  if (count('unknown') > 0) return { status: 'partial', reason: 'unknown_outcome' };
  const closing = closingNotice(answer);
  if (closing !== undefined) return { status: 'partial', reason: closing };
  if (failed > 0 && succeeded === 0) return { status: 'failed', reason: 'tool_failures' };
  if (failed > 0) return unrecoveredFailures(reports) > 0
    ? { status: 'partial', reason: 'tool_failures' } : { status: 'completed', reason: 'recovered_tool_failures' };
  return { status: 'completed', reason: 'final_answer' };
}
