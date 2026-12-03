import type { AssistantMessage, Message } from '../../contracts/messages/message.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import type { ModelDecision } from '../../contracts/models/decision.js';
import type { ModelFailure, ModelRequest } from '../../contracts/models/gateway.js';
import { parseModelDecision } from '../../contracts/models/decision.js';
import { parseModelUsage } from '../../contracts/models/usage.js';
import { closingOutputAllowance, prepareModelContext } from './prepare-model.js';
import type { StepContext } from './types.js';
import { RunInterrupted } from '../policies/control.js';
import { BudgetExceeded } from '../policies/limits.js';
import { TOOL_SEARCH_NAME } from '../../contracts/discovery/state.js';
import { withDiscoveryExchanges } from '../context/transient.js';
import { isClientToolName } from './client-tools.js';
import { isMemoryTool } from './memory-definitions.js';
import { isAgentTool } from './agent-definitions.js';
import { coerceArguments } from '../execution/coerce-arguments.js';
import { askDecision } from './ask-user-step.js';
import { BUDGET_CLOSING_NOTICE } from './outcome.js';

export type ModelStep =
  | { readonly kind: 'agents'; readonly assistant: AssistantMessage; readonly calls: readonly import('../../contracts/messages/message.js').ToolCall[] }
  | { readonly kind: 'memory'; readonly assistant: AssistantMessage; readonly calls: readonly import('../../contracts/messages/message.js').ToolCall[] }
  | { readonly kind: 'client'; readonly assistant: AssistantMessage; readonly calls: readonly import('../../contracts/messages/message.js').ToolCall[] }
  | { readonly kind: 'discovery'; readonly assistant: AssistantMessage; readonly call: import('../../contracts/messages/message.js').ToolCall }
  | { readonly kind: 'ask_rejected'; readonly assistant: AssistantMessage; readonly call: import('../../contracts/messages/message.js').ToolCall; readonly reason: string }
  | { readonly kind: 'decision'; readonly decision: ModelDecision; readonly assistant: AssistantMessage }
  | { readonly kind: 'failure'; readonly failure: ModelFailure }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'cancelled' };

export type { StepContext } from './types.js';

function knownCallIds(history: readonly Message[]): Set<string> {
  return new Set(history.flatMap(message => message.role === 'assistant' ? (message.toolCalls ?? []).map(call => call.id) : []));
}

/** Assistant message for the decision, or undefined when it reuses a call ID already in history. */
function assistantMessage(context: StepContext, decision: ModelDecision): AssistantMessage | undefined {
  if (decision.kind === 'tool_calls') {
    const known = knownCallIds(withDiscoveryExchanges(context.state.history, context.discovery.exchanges));
    if (decision.calls.some(call => known.has(call.id))) return undefined;
  }
  const content = decision.kind !== 'needs_input' ? decision.content
    : [{ type: 'text', text: decision.question }, ...(decision.request === undefined ? [] : [{ type: 'json', data: decision.request }])];
  const message = parseMessage({
    id: context.deps.ids.next('message'), role: 'assistant', content,
    ...(decision.kind === 'tool_calls' ? { toolCalls: decision.calls } : {}),
  });
  return message.role === 'assistant' ? message : undefined;
}

async function generate(context: StepContext, request: ModelRequest) {
  return context.control.call(signal => context.deps.model.generate(request, { signal }));
}

/** One model call over the complete current history. Unexpected gateway faults propagate. */
export async function requestDecision(context: StepContext): Promise<ModelStep> {
  const { deps, state } = context;
  const stepId = deps.ids.next('step');
  const modelCallId = deps.ids.next('model_call');
  const checkpoint = state.contextCheckpoint;
  const normal = await prepareModelContext(context, stepId, modelCallId);
  const closing = context.budget.tokens.shouldClose(normal.estimate.tokens, normal.request.maxOutputTokens, closingOutputAllowance(context));
  if (closing) {
    if (checkpoint === undefined) delete state.contextCheckpoint;
    else state.contextCheckpoint = checkpoint;
  }
  const prepared = closing ? await prepareModelContext(context, stepId, modelCallId, true) : normal;
  return dispatchDecision(context, prepared, closing);
}

async function dispatchDecision(context: StepContext, prepared: Awaited<ReturnType<typeof prepareModelContext>>, closing: boolean): Promise<ModelStep> {
  const { stepId, modelCallId } = prepared.request;
  const reservation = context.budget.tokens.reserve(prepared.estimate.tokens, prepared.request.maxOutputTokens);
  const request = Object.freeze({ ...prepared.request, maxOutputTokens: reservation.output });
  await context.emit({ type: 'model_call_started', stepId, modelCallId,
    ...(context.state.contextCheckpoint === undefined ? {} : { contextCheckpoint: context.state.contextCheckpoint }) });
  const result = await generate(context, request);
  const limit = context.budget.output('model', result);
  const usage = parseModelUsage(result.usage);
  context.budget.tokens.settle(reservation.reserved, usage);
  await context.emit({ type: 'model_call_finished', modelCallId, ok: result.ok, usage,
    ...(result.ok ? {} : { failureCode: result.error.code, ...(result.error.diagnostic ? { failureDetail: result.error.diagnostic } : {}) }) });
  assertDispatchAllowed(context, limit);
  if (closing) return closeDecision(context, result);
  context.budget.tokens.assertAvailable();
  if (usage.source === 'provider' && usage.outputTokens !== null && usage.outputTokens > reservation.output) {
    throw new BudgetExceeded('model_output_limit');
  }
  if (!result.ok) return { kind: 'failure', failure: result.error };
  return normalizeDecision(context, result.decision);
}

function assertDispatchAllowed(context: StepContext, limit: ReturnType<StepContext['budget']['output']>) {
  const stopped = context.control.check();
  if (stopped !== undefined) throw new RunInterrupted(stopped);
  if (limit !== undefined) throw new BudgetExceeded(limit);
}

function closeDecision(context: StepContext, result: Awaited<ReturnType<typeof generate>>): ModelStep {
  if (!result.ok || result.decision.kind !== 'final' || result.decision.content.length === 0) {
    throw new BudgetExceeded('token_limit');
  }
  const step = normalizeDecision(context, result.decision);
  if (step.kind !== 'decision' || step.decision.kind !== 'final') throw new BudgetExceeded('token_limit');
  return { ...step, assistant: { ...step.assistant,
    content: [{ type: 'json', data: { viperRunNotice: BUDGET_CLOSING_NOTICE } }, ...step.assistant.content] } };
}

function normalizeDecision(context: StepContext, value: unknown): ModelStep {
  let decision: ModelDecision;
  try { decision = searchAlone(context, withRepairedArguments(context, parseModelDecision(value))); } catch { return { kind: 'invalid' }; }
  const ask = askDecision(context, decision);
  decision = ask.decision;
  const assistant = assistantMessage(context, decision);
  if (assistant === undefined) return { kind: 'invalid' };
  if (ask.kind === 'rejected') return { kind: 'ask_rejected', assistant, call: ask.call, reason: ask.reason };
  const special = specialStep(context, decision, assistant);
  if (special !== undefined) return special;
  if (decision.kind === 'tool_calls') context.budget.propose(decision.calls, context.index);
  return { kind: 'decision', decision, assistant };
}

/**
 * Tool search must be the only call of its step (its exchange is a transient projection). Models often batch it with
 * the calls they intend to make next (seen with Claude Haiku 5.5, 2026-11-30): that used to be an invalid response, retried
 * once and then the run failed. Now only the search runs; the other calls were never executed, and the model repeats
 * them after it has seen the search result.
 */
function searchAlone(context: StepContext, decision: ModelDecision): ModelDecision {
  if (decision.kind !== 'tool_calls' || !context.discovery.enabled || decision.calls.length < 2) return decision;
  const search = decision.calls.find(call => call.name === TOOL_SEARCH_NAME);
  return search === undefined ? decision : Object.freeze({ ...decision, calls: Object.freeze([search]) });
}

/**
 * A call whose arguments fail the tool schema only because of string-typed values ("29332" for an integer, JSON text
 * for an array) is repaired before the assistant message exists, so history, proposals, approvals and dispatch all
 * carry the same final arguments. A call is changed only when the repaired arguments validate.
 */
function withRepairedArguments(context: StepContext, decision: ModelDecision): ModelDecision {
  if (decision.kind !== 'tool_calls') return decision;
  const calls = decision.calls.map(call => {
    const schema = context.index.find(call.name)?.definition.inputSchema;
    if (schema === undefined || context.deps.validator.validate(schema, call.arguments).ok) return call;
    const repaired = coerceArguments(schema, call.arguments);
    return context.deps.validator.validate(schema, repaired).ok ? Object.freeze({ ...call, arguments: repaired }) : call;
  });
  return calls.every((call, index) => call === decision.calls[index]) ? decision : Object.freeze({ ...decision, calls: Object.freeze(calls) });
}

/** Tool search (discovery) or client tools: steps handled outside MCP dispatch. */
function specialStep(context: StepContext, decision: ModelDecision, assistant: AssistantMessage): ModelStep | undefined {
  if (decision.kind !== 'tool_calls') return undefined;
  const native = nativeStep(context, decision.calls, assistant);
  if (native !== undefined) return native;
  if (context.discovery.enabled && decision.calls.some(call => call.name === TOOL_SEARCH_NAME)) {
    if (decision.calls.length !== 1 || decision.calls[0]?.name !== TOOL_SEARCH_NAME) return { kind: 'invalid' };
    return { kind: 'discovery', assistant, call: decision.calls[0] };
  }
  if (decision.calls.some(call => isClientToolName(call.name))) return { kind: 'client', assistant, calls: decision.calls };
  return undefined;
}

/** Engine-native tools (sub-agents, memory): answered by the engine, never dispatched through MCP. */
function nativeStep(context: StepContext, calls: readonly import('../../contracts/messages/message.js').ToolCall[], assistant: AssistantMessage): ModelStep | undefined {
  const kind = context.deps.agents !== undefined && calls.some(call => isAgentTool(call.name)) ? 'agents'
    : calls.some(call => isMemoryTool(call.name)) ? 'memory' : undefined;
  if (kind === undefined) return undefined;
  context.budget.propose(calls, context.index);
  return { kind, assistant, calls };
}
