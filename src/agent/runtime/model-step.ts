import type { ModelRequest, ModelResult } from '../../contracts/models/gateway.js';
import type { ModelUsage } from '../../contracts/models/usage.js';
import type { ContextCheckpoint } from '../../contracts/context/checkpoint.js';
import { parseModelUsage } from '../../contracts/models/usage.js';
import { closingOutputAllowance, prepareModelContext } from './prepare-model.js';
import type { StepContext } from './types.js';
import { RunInterrupted } from '../policies/control.js';
import { BudgetExceeded } from '../policies/limits.js';
import { BUDGET_CLOSING_NOTICE, STEP_CLOSING_NOTICE } from './outcome.js';
import { TaskTokenAdmissionDenied } from '../policies/token-budget.js';
import type { TaskTokenUsage } from '../../contracts/state/task-tokens.js';
import { judgedAnswer } from './continuation.js';
import { normalizeDecision, type ModelStep } from './model-decision.js';

/**
 * Tells the user the answer is not the end. viper-ui replaces a whole message that says "Ketik lanjut" next to a limit by its
 * limit card, which would hide this answer, so the wording must not match that rule (QuotaLimitAlert.isLimitNotice).
 */
const CONTINUE_HINT = '\n\nPekerjaan ini belum selesai. Kirim **lanjut** untuk meneruskan dari titik ini.';

export type { StepContext } from './types.js';

type Prepared = Awaited<ReturnType<typeof prepareModelContext>>;
type CallId = Pick<ModelRequest, 'stepId' | 'modelCallId'>;

async function generate(context: StepContext, request: ModelRequest, closing: boolean): Promise<ModelResult> {
  try {
    return await context.control.call(signal => context.deps.model.generate(request, { signal }));
  } catch (error) {
    if (!closing || error instanceof RunInterrupted) throw error;
    // The closing attempt was already reserved. Record the failure without sending its diagnostic to the user.
    return { ok: false, error: { code: 'transport', message: 'The closing request failed', retryable: false },
      usage: { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } };
  }
}

/** One model call over the complete current history. Unexpected gateway faults propagate. */
export async function requestDecision(context: StepContext): Promise<ModelStep> {
  const { deps, state } = context;
  const ids = { stepId: deps.ids.next('step'), modelCallId: deps.ids.next('model_call') };
  const checkpoint = state.contextCheckpoint;
  const task = await deps.taskTokens?.();
  if (context.budget.isFinalStep()) return finalStepDecision(context, ids, task);
  if (task?.closing) throw new BudgetExceeded('token_limit');
  const work = await workDecision(context, ids, task);
  if (work !== undefined) return work;
  restoreContext(context, checkpoint);
  return closingDecision(context, ids, await deps.taskTokens?.());
}

async function finalStepDecision(context: StepContext, ids: CallId, task: TaskTokenUsage | undefined): Promise<ModelStep> {
  try {
    return await closingDecision(context, ids, task);
  } catch (error) {
    if (error instanceof BudgetExceeded) throw new BudgetExceeded('step_limit');
    throw error;
  }
}

function restoreContext(context: StepContext, checkpoint: ContextCheckpoint | undefined) {
  if (checkpoint === undefined) delete context.state.contextCheckpoint;
  else context.state.contextCheckpoint = checkpoint;
}

async function workDecision(context: StepContext, ids: CallId, task: TaskTokenUsage | undefined): Promise<ModelStep | undefined> {
  const tokens = context.budget.tokens;
  const available = task?.workRemaining ?? Infinity;
  if (!tokens.canFit(0, 1, available)) return undefined;
  const prepared = await prepareModelContext(context, ids.stepId, ids.modelCallId);
  const { estimate, request } = prepared;
  if (tokens.shouldClose(estimate.tokens, request.maxOutputTokens, closingOutputAllowance(context))
    || !tokens.canFit(estimate.tokens, request.maxOutputTokens, available)) return undefined;
  try { return await dispatchDecision(context, prepared, false, task); }
  catch (error) {
    // A sibling used the last work tokens after the advisory read. The root can still use its closing reserve.
    if (!(error instanceof TaskTokenAdmissionDenied) || !task?.root) throw error;
    return undefined;
  }
}

function taskAllowance(closing: boolean, task?: TaskTokenUsage) {
  if (task === undefined) return Infinity;
  return closing && task.root ? task.remaining : task.workRemaining;
}

async function closingDecision(context: StepContext, ids: CallId, task: TaskTokenUsage | undefined): Promise<ModelStep> {
  const available = taskAllowance(true, task);
  if (task?.closing || !context.budget.tokens.canFit(0, 1, available)) throw new BudgetExceeded('token_limit');
  try {
    const prepared = await prepareModelContext(context, ids.stepId, ids.modelCallId, true, available);
    return await dispatchDecision(context, prepared, true, task);
  } catch (error) {
    if (closingCannotFinish(error)) throw new BudgetExceeded('token_limit');
    throw error;
  }
}

function closingCannotFinish(error: unknown): boolean {
  return (error instanceof BudgetExceeded && (error.reason === 'context_input_limit' || error.reason === 'model_output_limit'))
    || (error instanceof RunInterrupted && error.reason === 'deadline_exceeded');
}

async function startModelCall(context: StepContext, prepared: Prepared, closing: boolean, task: TaskTokenUsage | undefined) {
  const { stepId, modelCallId } = prepared.request;
  const tokens = context.budget.tokens;
  const reservation = tokens.reserve(prepared.estimate.tokens, prepared.request.maxOutputTokens, taskAllowance(closing, task));
  try {
    await context.emit({ type: 'model_call_started', stepId, modelCallId,
      ...(task === undefined ? {} : { taskTokens: closing && task.root ? 'closing' as const : 'work' as const }),
      ...(context.state.contextCheckpoint === undefined ? {} : { contextCheckpoint: context.state.contextCheckpoint }) });
  } catch (error) {
    if (error instanceof TaskTokenAdmissionDenied) tokens.release(reservation.reserved);
    throw error;
  }
  return reservation;
}

async function dispatchDecision(context: StepContext, prepared: Prepared, closing: boolean, task?: TaskTokenUsage): Promise<ModelStep> {
  const reservation = await startModelCall(context, prepared, closing, task);
  const request = Object.freeze({ ...prepared.request, maxOutputTokens: reservation.output,
    ...(context.input.verifyOutcome === undefined ? {} : { withholdText: true as const }) });
  const result = await generate(context, request, closing);
  const limit = context.budget.output('model', result);
  const usage = parseModelUsage(result.usage);
  context.budget.tokens.settle(reservation.reserved, usage, !result.ok && result.error.unbilled === true);
  await finishModelCall(context, request.modelCallId, result, usage);
  assertDispatchAllowed(context, limit);
  if (!closing) assertOutputTokens(usage, reservation.output);
  const step = closing ? closeDecision(context, result) : await workResult(context, result, task !== undefined);
  if (step.kind !== 'decision' || step.decision.kind === 'tool_calls') return step;
  const answer = await judgedAnswer(context, { assistant: step.assistant, decision: step.decision }, closing);
  return answer === undefined ? { kind: 'next_step' } : { kind: 'decision', ...answer };
}

function finishModelCall(context: StepContext, modelCallId: ModelRequest['modelCallId'], result: ModelResult, usage: ModelUsage) {
  return context.emit({ type: 'model_call_finished', modelCallId, ok: result.ok, usage,
    ...(result.ok ? {} : { failureCode: result.error.code, ...(result.error.diagnostic ? { failureDetail: result.error.diagnostic } : {}) }) });
}

function assertOutputTokens(usage: ModelUsage, allowance: number) {
  if (usage.source === 'provider' && usage.outputTokens !== null && usage.outputTokens > allowance) {
    throw new BudgetExceeded('model_output_limit');
  }
}

async function workResult(context: StepContext, result: ModelResult, shared: boolean): Promise<ModelStep> {
  const tokens = context.budget.tokens;
  if (!shared || !result.ok || result.decision.kind !== 'final') tokens.assertAvailable();
  if (!result.ok) return { kind: 'failure', failure: result.error };
  if (shared && result.decision.kind === 'tool_calls') {
    const left = await context.deps.taskTokens?.();
    if (left !== undefined && !tokens.canFit(0, 1, left.workRemaining)) return { kind: 'next_step' };
  }
  return normalizeDecision(context, result.decision);
}

function assertDispatchAllowed(context: StepContext, limit: ReturnType<StepContext['budget']['output']>) {
  const stopped = context.control.check();
  if (stopped !== undefined) throw new RunInterrupted(stopped);
  if (limit !== undefined) throw new BudgetExceeded(limit);
}

function closeDecision(context: StepContext, result: ModelResult): ModelStep {
  if (!result.ok || result.decision.kind !== 'final' || result.decision.content.length === 0) {
    throw new BudgetExceeded('token_limit');
  }
  const step = normalizeDecision(context, result.decision);
  if (step.kind !== 'decision' || step.decision.kind !== 'final') throw new BudgetExceeded('token_limit');
  return { ...step, assistant: { ...step.assistant,
    content: [{ type: 'json', data: { viperRunNotice: context.budget.isFinalStep() ? STEP_CLOSING_NOTICE : BUDGET_CLOSING_NOTICE } },
      ...step.assistant.content, { type: 'text', text: CONTINUE_HINT }] } };
}
