import type { Message } from '../../contracts/messages/message.js';
import { rejectAsk } from './ask-user-step.js';
import type { ModelDecision } from '../../contracts/models/decision.js';
import type { StepContext } from './model-step.js';
import { requestDecision } from './model-step.js';
import { exhaustedAnswer } from './no-progress.js';
import { finalAnswerStop } from './outcome.js';
import { RunInterrupted } from '../policies/control.js';
import { BudgetExceeded } from '../policies/limits.js';
import { createLoopContext } from './context.js';
import { guardedStop } from './stops.js';
import type { RunLoopDependencies, RunLoopInput, RunLoopResult, RunStop } from './types.js';
import type { ToolCallReport } from '../execution/dispatch.js';
import { discoverTools } from './discovery.js';
import { runClientTools } from './client-tools.js';
import { runMemoryTools } from './memory-tools.js';
import { appendAgentReports, runAgentTools } from './agent-tools.js';
import { executeBatchCalls } from './hybrid-tools.js';
import { reconciling } from './continuation.js';
import { emitRecoveryChange, limitNotice, recoverModelFailure, settleRecovery, transientRetryWait, unavailableNotice } from './recovery.js';
import { delay } from '../../shared/async/delay.js';

/**
 * Model -> validated MCP calls -> normalized results -> model, until a final answer, a pause,
 * a failure or cancellation. Orchestration only: context, planning, dispatch and outcome
 * classification live in narrow modules. Durability is the event sink's job (P04).
 */
export async function runAgentLoop(input: RunLoopInput, deps: RunLoopDependencies): Promise<RunLoopResult> {
  const context = createLoopContext(input, deps);
  try { return await driveAgentLoop(context); } finally { context.control.close(); }
}

export async function driveAgentLoop(context: StepContext): Promise<RunLoopResult> {
  for (;;) {
    const stop = await guardedStep(context);
    if (stop !== undefined) {
      await context.emit({ type: 'run_stopped', status: stop.status, reason: stop.reason,
        ...(stop.modelFailure ? { modelFailureCode: stop.modelFailure.code } : {}) });
      return snapshotLoopResult(context, stop);
    }
  }
}

export function snapshotLoopResult(context: StepContext, stop: RunStop): RunLoopResult {
  const { state } = context;
  return Object.freeze({ ...stop, messages: Object.freeze([...state.appended]),
    toolCalls: Object.freeze([...state.reports]), modelCalls: state.modelCalls, budget: context.budget.snapshot() });
}

async function guardedStep(context: StepContext): Promise<RunStop | undefined> {
  try { return await runStep(context); } catch (error) {
    if (error instanceof BudgetExceeded) return withLimitNotice(context, guardedStop(error.reason, context.state.reports));
    if (error instanceof RunInterrupted) return guardedStop(error.reason, context.state.reports);
    throw error;
  }
}

/** A limit ends the run with an explanation and a way to continue (see recovery.ts), not a bare failure. */
export async function withLimitNotice(context: StepContext, stop: RunStop): Promise<RunStop> {
  const notice = limitNotice(context, stop.reason);
  if (notice !== undefined) await appendRuntimeMessages(context, [notice]);
  if (reconciling(context)) return { status: 'partial', reason: 'unverified_outcome' };
  const closingLimit = stop.reason === 'token_limit' || (stop.reason === 'step_limit' && context.budget.limits.reserveFinalStep);
  return closingLimit && notice !== undefined ? { ...stop, status: 'partial' } : stop;
}

function preflight(context: StepContext): RunStop | undefined {
  const { input, state } = context;
  const interrupted = context.control.check();
  if (interrupted !== undefined) return guardedStop(interrupted, state.reports);
  if (state.modelCalls >= input.maxModelCalls) return { status: 'failed', reason: 'model_call_limit' };
  return undefined;
}

export async function appendRuntimeMessages(context: StepContext, messages: readonly Message[], decision?: ModelDecision['kind'] | 'host_final'): Promise<void> {
  for (const message of messages) {
    context.state.history.push(message);
    context.state.appended.push(message);
    await context.emit({ type: 'message_appended', message, ...(decision === undefined ? {} : { decision }) });
  }
}

/**
 * Appends waiting steering messages (user role) to the history. Only at a step boundary where every tool call
 * is answered: before a model call, or when the model would stop, so the user is heard before the run concludes.
 */
export async function appendSteering(context: StepContext): Promise<boolean> {
  const take = context.deps.steering?.take;
  if (take === undefined) return false;
  const messages = (await take()).filter(message => message.role === 'user'
    && !context.state.history.some(existing => existing.id === message.id));
  if (messages.length > 0) await appendRuntimeMessages(context, messages);
  return messages.length > 0;
}

function preflightStop(context: StepContext, stop: RunStop): Promise<RunStop> | RunStop {
  return stop.status === 'failed' ? withLimitNotice(context, stop) : stop;
}

async function recovering(context: StepContext, step: Awaited<ReturnType<typeof requestDecision>>): Promise<boolean> {
  const before = context.state.recovery;
  if (step.kind === 'invalid') {
    const retry = recoverModelFailure(context.state, 'invalid');
    await emitRecoveryChange(context, before);
    return retry;
  }
  if (step.kind !== 'failure') { settleRecovery(context.state); await emitRecoveryChange(context, before); return false; }
  const wait = transientRetryWait(context, step.failure);
  if (wait === undefined) {
    const retry = recoverModelFailure(context.state, step.failure);
    await emitRecoveryChange(context, before);
    return retry;
  }
  await emitRecoveryChange(context, before);
  await delay(wait, { signal: context.control.signal }).catch(() => undefined); // Stop/deadline: preflight reports it
  return true;
}

async function modelFailureStop(context: StepContext, stop: RunStop): Promise<RunStop> {
  const notice = stop.modelFailure === undefined ? undefined : unavailableNotice(context, stop.modelFailure);
  if (notice !== undefined) await appendRuntimeMessages(context, [notice]);
  return stop;
}

async function runStep(context: StepContext): Promise<RunStop | undefined> {
  const blocked = preflight(context);
  if (blocked !== undefined) return preflightStop(context, blocked);
  await appendSteering(context);
  await appendAgentReports(context);
  const answer = exhaustedAnswer(context);
  if (answer) {
    await appendRuntimeMessages(context, [answer], 'host_final');
    return concludeAnswer(context, { kind: 'final', content: answer.content }, context.control.check());
  }
  context.budget.step();
  context.state.modelCalls += 1;
  const step = await requestDecision(context);
  if (await recovering(context, step)) return undefined; // cut-off, unusable or transient failures are retried
  if (isAuxiliary(step)) return auxiliaryStep(context, step);
  switch (step.kind) {
    case 'cancelled': return { status: 'cancelled', reason: 'cancelled' };
    case 'failure': return modelFailureStop(context, { status: 'failed', reason: 'model_failure', modelFailure: step.failure });
    case 'invalid': return { status: 'failed', reason: 'invalid_model_response' };
    case 'next_step': return undefined;
    case 'decision':
      await appendRuntimeMessages(context, [step.assistant], step.decision.kind);
      return handleRuntimeDecision(context, step.decision);
  }
}

async function concludeAnswer(context: StepContext, decision: Exclude<ModelDecision, { kind: 'tool_calls' }>,
  interrupted: ReturnType<StepContext['control']['check']>): Promise<RunStop | undefined> {
  if (interrupted !== undefined) return guardedStop(interrupted, context.state.reports);
  if (await appendSteering(context)) return undefined; // answer the user's new message before concluding
  if (decision.kind === 'final') return finalAnswerStop(context.state.reports, context.state.history.at(-1), context.state.history);
  return { status: 'waiting_for_input', reason: 'needs_input', question: decision.question };
}

export async function handleRuntimeDecision(context: StepContext, decision: ModelDecision, priorReports: readonly ToolCallReport[] = []): Promise<RunStop | undefined> {
  const interrupted = context.control.check();
  if (decision.kind !== 'tool_calls') return concludeAnswer(context, decision, interrupted);
  return executeBatchCalls(context, decision.calls, priorReports, (c, m) => appendRuntimeMessages(c, m));
}

type Step = Awaited<ReturnType<typeof requestDecision>>;
type AuxiliaryStep = Extract<Step, { kind: 'agents' | 'memory' | 'discovery' | 'client' | 'ask_rejected' }>;
const AUXILIARY: ReadonlySet<Step['kind']> = new Set(['agents', 'memory', 'discovery', 'client', 'ask_rejected']);
const isAuxiliary = (step: Step): step is AuxiliaryStep => AUXILIARY.has(step.kind);

/** Steps answered outside MCP dispatch; only a sub-agent wait can stop the run (it parks). */
async function auxiliaryStep(context: StepContext, step: AuxiliaryStep): Promise<RunStop | undefined> {
  if (step.kind === 'agents') return runAgentTools(context, step.assistant, step.calls);
  if (step.kind === 'memory') return runMemoryTools(context, step.assistant, step.calls);
  if (step.kind === 'discovery') { await discoverTools(context, step.assistant, step.call); return undefined; }
  if (step.kind === 'ask_rejected') { await rejectAsk(context, step.assistant, step.call, step.reason); return undefined; }
  return runClientTools(context, step.assistant, step.calls);
}
