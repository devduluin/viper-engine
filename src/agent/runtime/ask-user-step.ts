import type { AssistantMessage, ToolCall } from '../../contracts/messages/message.js';
import type { JsonObject } from '../../contracts/messages/json.js';
import type { ModelDecision } from '../../contracts/models/decision.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import type { StepContext } from './types.js';
import { ASK_REQUEST_KIND, ASK_USER, MAX_QUESTIONS_PER_RUN, countAskRequests, parseAskRequest, type AskRequest } from './ask-user.js';

/**
 * The model step side of viper_ask_user (see ask-user.ts):
 * - the question is asked alone: other calls batched with it are dropped before anything runs (never "ask while doing");
 * - a valid question within the per-run budget becomes a `needs_input` decision carrying the structured request;
 * - an invalid one, or one over budget, stays a tool call that the engine answers with an error, so the model corrects
 *   itself or decides on its own instead of the run failing.
 */
export type AskOutcome =
  | { readonly kind: 'none'; readonly decision: ModelDecision }
  | { readonly kind: 'ask'; readonly decision: ModelDecision }
  | { readonly kind: 'rejected'; readonly decision: ModelDecision; readonly call: ToolCall; readonly reason: string };

/** Text form of the question: what the model sees in its history and what text-only channels show. */
export function askText(request: AskRequest): string {
  const lines = [request.header ? `${request.header}: ${request.question}` : request.question];
  request.options.forEach((option, index) => {
    lines.push(`${index + 1}. ${option.label}${option.recommended ? ' (rekomendasi)' : ''}${option.description ? ` - ${option.description}` : ''}`);
  });
  if (request.allowFreeText && request.options.length > 0) lines.push('Atau tulis jawaban sendiri.');
  return lines.join('\n');
}

export function askDecision(context: StepContext, decision: ModelDecision): AskOutcome {
  if (decision.kind !== 'tool_calls') return { kind: 'none', decision };
  const call = decision.calls.find(item => item.name === ASK_USER);
  if (call === undefined) return { kind: 'none', decision };
  const alone: ModelDecision = Object.freeze({ ...decision, calls: Object.freeze([call]) });
  const parsed = parseAskRequest(call.arguments);
  if (typeof parsed === 'string') return { kind: 'rejected', decision: alone, call, reason: `Invalid question: ${parsed}. Fix it or decide yourself.` };
  if ((context.input.resume?.askQuestions ?? 0) + countAskRequests(context.state.appended) >= MAX_QUESTIONS_PER_RUN) {
    return { kind: 'rejected', decision: alone, call,
      reason: `Question limit reached (${MAX_QUESTIONS_PER_RUN} per run). Decide with the most sensible option and say which one you chose.` };
  }
  const request = { kind: ASK_REQUEST_KIND, ...parsed } as unknown as JsonObject;
  return { kind: 'ask', decision: Object.freeze({ kind: 'needs_input', question: askText(parsed), request }) };
}

/** Answers a rejected ask call with an error result, journaled like other natively answered calls. */
export async function rejectAsk(context: StepContext, assistant: AssistantMessage, call: ToolCall, reason: string): Promise<void> {
  const result = parseMessage({ id: context.deps.ids.next('message'), role: 'tool', toolCallId: call.id, outcome: 'error',
    content: [{ type: 'json', data: { error: reason } }] });
  const messages = [assistant, result];
  context.state.history.push(...messages); context.state.appended.push(...messages);
  await context.emit({ type: 'client_tools_completed', messages });
}
