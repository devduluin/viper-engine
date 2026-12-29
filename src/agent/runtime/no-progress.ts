import type { StepContext, LoopState } from './types.js';
import { BudgetExceeded } from '../policies/limits.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import type { ToolCallReport } from '../execution/dispatch.js';
import { canonicalJson } from '../../shared/fingerprints/canonical-json.js';
import type { OutcomeEvidence } from './verification.js';

function readTool(report: ToolCallReport) {
  return report.readOnly && report.status === 'succeeded' && report.dispatchState === 'sent_or_unknown' ? report.tool : undefined;
}

function singleRead({ history, reports }: LoopState, index: 1 | 2): OutcomeEvidence | undefined {
  const report = reports.at(-index)!;
  const tool = readTool(report);
  const result = history.at(1 - index * 2);
  const batch = history.at(-index * 2);
  if (!tool || result?.role !== 'tool' || result.toolCallId !== report.id) return;
  if (batch?.role !== 'assistant' || batch.toolCalls?.length !== 1) return;
  const call = batch.toolCalls[0]!;
  if (call.id === report.id) return { call, result, tool };
}

function limitOnly(first: OutcomeEvidence, last: OutcomeEvidence): boolean {
  const { limit: a, ...before } = first.call.arguments;
  const { limit: b, ...after } = last.call.arguments;
  return typeof a === 'number' && typeof b === 'number' && a > 0 && b > a
    && canonicalJson(first.tool) === canonicalJson(last.tool) && canonicalJson(before) === canonicalJson(after)
    && canonicalJson(first.result.content) === canonicalJson(last.result.content);
}

/** A new page, changed data, batch, failure or intervening steering message breaks the streak. */
function readAnswer({ state, input }: StepContext) {
  if (!input.exhaustedRead || input.verifyOutcome || state.reports.length !== 2) return;
  const last = singleRead(state, 1);
  const first = singleRead(state, 2);
  if (first?.result.outcome !== 'success' || last?.result.outcome !== 'success') return;
  try {
    if (limitOnly(first, last)) return input.exhaustedRead(first, last);
  } catch { return undefined; }
}

export function exhaustedAnswer(context: StepContext) {
  const text = readAnswer(context);
  if (typeof text !== 'string' || !text.trim() || text.length > 2048) return;
  const answer = parseMessage({ id: context.deps.ids.next('message'), role: 'assistant', content: [{ type: 'text', text }] });
  const reason = context.budget.output('model', answer);
  if (reason) throw new BudgetExceeded(reason);
  return answer;
}
