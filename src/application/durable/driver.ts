import { scopeFromAuthenticatedIdentity } from '../../contracts/identity/scope.js';
import { createLoopContext } from '../../agent/runtime/context.js';
import { parseLeaseDuration, parseWorkerId } from '../../contracts/state/leases.js';
import { LeaseGuard, LeaseInterrupted } from './lease-guard.js';
import { DurableSession, JournalError } from './session.js';
import { decodeState, initialState } from './state.js';
import { persistEvent } from './events.js';
import { policy, policyRejection } from './approval-policy.js';
import { recover } from './recovery.js';
import { continueRun, stop } from './continue.js';
import type { DriverResult, DurableDriverDependencies } from './types.js';
import type { RunClaim } from '../../contracts/state/leases.js';
import type { PriorRunIdentity } from '../../contracts/state/checkpoints.js';
import { isTerminalRunStatus } from '../../contracts/state/run-state.js';
import { deliveryPlan } from './plan.js';
import { contextPlan, inheritContext, resumeContext } from './context-state.js';
import { countAskRequests } from '../../agent/runtime/ask-user.js';
import { parseApprovalTtl } from '../runs/approval-ttl.js';
import { takeSteering } from './steering.js';
import { subAgentWiring } from './agents.js';

function shouldYield(error: unknown, guard: LeaseGuard): boolean {
  if (guard.interrupted || error instanceof LeaseInterrupted) return true;
  // steering_pending: a stop met a waiting user message; the next delivery appends it before concluding.
  return error instanceof JournalError && ['lease_lost', 'revision_conflict', 'steering_pending'].includes(error.code);
}

/** One durable work delivery. Hosting/polling/HTTP are separate P06 concerns. */
export class DurableRunDriver {
  constructor(private readonly deps: DurableDriverDependencies) {
    const leaseMs = parseLeaseDuration(deps.leaseMs ?? 30000);
    const heartbeat = deps.heartbeatMs ?? Math.floor(leaseMs / 3);
    if (!Number.isSafeInteger(heartbeat) || heartbeat < 1 || heartbeat >= leaseMs / 2) throw new RangeError('Invalid heartbeat interval');
    parseApprovalTtl(deps.approvalTtlMs);
  }

  async runOnce(workerId: string, shutdown?: AbortSignal): Promise<DriverResult> {
    parseWorkerId(workerId);
    if (shutdown?.aborted) return { kind: 'idle' };
    const claim = await this.deps.leases.claimNext(workerId, this.deps.clock.now(), this.deps.leaseMs ?? 30000);
    if (claim === undefined) return { kind: 'idle' };
    const scope = scopeFromAuthenticatedIdentity(claim.owner);
    const guard = new LeaseGuard(claim, scope, this.deps, shutdown);
    guard.start();
    let session: DurableSession | undefined;
    try {
      session = await this.prepare(claim, guard);
      return await this.execute(session);
    } catch (error) {
      return await this.failure(error, claim, guard, session);
    } finally {
      session?.context?.control.close();
      await guard.close();
      await this.deps.leases.release(claim.runId, claim.lease, this.deps.clock.now()).catch(() => undefined);
    }
  }

  private async execute(session: DurableSession): Promise<DriverResult> {
    const recovered = await recover(session);
    session.syncHistory();
    const result = session.guard.cancelled ? await stop(session, { status: 'cancelled', reason: 'cancelled' })
      : recovered === 'unknown' ? await stop(session, { status: 'partial', reason: 'unknown_outcome' }) : await continueRun(session);
    return { kind: 'settled', runId: session.claim.runId, status: result.status, reason: result.reason };
  }

  private async failure(error: unknown, claim: RunClaim, guard: LeaseGuard, session?: DurableSession): Promise<DriverResult> {
    if (shouldYield(error, guard)) return { kind: 'yielded', runId: claim.runId };
    if (error instanceof JournalError) await guard.refresh().catch(() => undefined);
    if (guard.interrupted) return { kind: 'yielded', runId: claim.runId };
    if (session === undefined || !session.guard.cancelled) {
      await this.deps.onDeliveryFailure?.(claim, error);
      throw error;
    }
    const loaded = await this.deps.checkpoints.load(session.scope, claim.runId);
    if (loaded.ok) session.restore(loaded.value);
    if (isTerminalRunStatus(session.checkpoint.run.status)) return { kind: 'settled', runId: claim.runId, status: session.checkpoint.run.status, reason: 'cancelled' };
    const result = await stop(session, { status: 'cancelled', reason: 'cancelled' });
    return { kind: 'settled', runId: claim.runId, status: result.status, reason: result.reason };
  }

  private async prepare(claim: RunClaim, guard: LeaseGuard): Promise<DurableSession> {
    const scope = scopeFromAuthenticatedIdentity(claim.owner);
    const loaded = await this.deps.checkpoints.load(scope, claim.runId, inheritOptions(this.deps));
    if (!loaded.ok) throw new JournalError(loaded.error.code);
    const delivery = await deliveryPlan(this.deps, scope, loaded.value, guard);
    const isolated = 'isolatedText' in delivery && delivery.isolatedText === true;
    const wiring = await subAgentWiring(isolated ? undefined : this.deps.subAgents, { scope, runId: claim.runId, ids: this.deps.ids,
      now: () => this.deps.clock.now(), cancelled: guard.cancelled, lease: claim.lease }, delivery);
    const plan = wiring.plan;
    if (loaded.value.execution === undefined && loaded.value.toolCalls.length > 0) throw new Error('Execution requires a managed checkpoint');
    const state = deliveryState(loaded.value, plan, this.deps.clock.now());
    const runDeps = await this.bindRunModel(state, loaded.value.execution !== undefined, guard.cancelled, claim.runId);
    const context = contextPlan(state, withModelContext(plan, this.deps, state, loaded.value.execution === undefined),
      loaded.value, guard.cancelled);
    inheritContext(state, loaded.value, { ...context, scope, conversationId: claim.conversationId, runId: claim.runId }, { cancelled: guard.cancelled, isolated });
    const session = new DurableSession(claim, scope, runDeps, loaded.value, state, guard);
    await guard.refresh();
    await session.commit(loaded.value.run.status === 'queued' ? [{ kind: 'run_transition', input: {
      to: 'running', expectedRevision: loaded.value.run.revision, at: this.deps.clock.now(), events: [session.event('run.started')] } }] : []);
    session.context = createLoopContext({ ...plan, ...context, scope, runId: claim.runId, conversationId: claim.conversationId,
      model: state.model, maxModelCalls: state.maxModelCalls, maxOutputTokens: state.maxOutputTokens, limits: state.limits, deadlineAt: state.deadlineAt,
      history: { scope, conversationId: claim.conversationId, messages: session.checkpoint.history },
      ...optionalInheritedTools(loaded.value.inheritedTools),
      signal: guard.controller.signal, resume: { ...resumeInput(state),
        askQuestions: countAskRequests(session.checkpoint.history, session.checkpoint.runMessageIds) },
    }, { ...loopDependencies(runDeps, isolated), policy: { decide: (tool, call) => policy(session, tool, call),
      rejection: (tool, call) => policyRejection(session, tool, call) },
      ...sharedTokenAccounting(runDeps, scope, claim.runId, isolated),
      beforeToolInvoke: (tool, call) => { guard.assert(); return this.deps.beforeToolInvoke?.(tool, call); },
      ...(this.deps.steeringInputs === undefined ? {} : { steering: { take: () => takeSteering(session) } }),
      ...(wiring.agents === undefined ? {} : { agents: wiring.agents }),
      ...(wiring.child === true ? { askUser: false } : {}),
      onEvent: event => persistEvent(session, event) });
    return session;
  }

  private async bindRunModel(state: ReturnType<typeof initialState>, resumed: boolean, cancelled: boolean, runId: RunClaim['runId']): Promise<DurableDriverDependencies> {
    if (cancelled || this.deps.resolveRunModel === undefined) return this.deps;
    const pinned = state.provider === undefined ? undefined : { provider: state.provider, model: state.model };
    const binding = await this.deps.resolveRunModel(pinned, runId);
    if (resumed && (binding.model !== state.model || (pinned !== undefined && binding.provider !== pinned.provider))) {
      throw new Error('The model pinned to this run is unavailable');
    }
    state.provider = binding.provider;
    state.model = binding.model;
    return { ...this.deps, provider: binding.provider, model: binding.gateway };
  }
}

function inheritOptions(deps: DurableDriverDependencies) {
  const accept = deps.inheritContext;
  return accept === undefined ? {} : { inherit: (prior: PriorRunIdentity) => accept(prior, deps.clock.now()) };
}

function resumeInput(state: ReturnType<typeof initialState>) {
  return { budget: state.budget, modelCalls: state.modelCalls, reports: state.reports,
    ...resumeContext(state), ...(state.recovery === undefined ? {} : { recovery: state.recovery }) };
}

function optionalInheritedTools(inheritedTools: readonly string[] | undefined) {
  return inheritedTools === undefined ? {} : { inheritedTools };
}

function deliveryState(checkpoint: import('../../contracts/state/checkpoints.js').RunCheckpoint,
  plan: Parameters<typeof initialState>[0], now: number) {
  if (checkpoint.execution !== undefined) return decodeState(checkpoint.execution.state);
  const state = initialState(plan, now);
  state.historyWindowFirst = checkpoint.history[0]?.id ?? null;
  return state;
}

function loopDependencies(deps: DurableDriverDependencies, isolated: boolean) {
  if (!isolated) return deps;
  const { clientTools: _client, userMemory: _memory, contextEvidence: _evidence, agents: _agents, ...textOnly } = deps;
  return { ...textOnly, askUser: false }; // isolated runs (e.g. titles) never stop to ask
}

function sharedTokenAccounting(deps: DurableDriverDependencies, scope: ReturnType<typeof scopeFromAuthenticatedIdentity>,
  runId: RunClaim['runId'], isolated: boolean) {
  if (isolated || !deps.sharedTaskTokenBudget) return {};
  return { taskTokens: () => deps.journal.taskTokens?.(scope, runId) ?? Promise.resolve(undefined) };
}

/**
 * The run's model decides its context window; the configured budget is the default for anything it leaves out.
 * A new run's budget was seeded from the static plan before its model was bound, so it is cleared and recomputed;
 * a resumed run keeps the budget it started with.
 */
function withModelContext<T extends { readonly context?: object }>(plan: T, deps: Pick<DurableDriverDependencies, 'contextForModel' | 'provider'>,
  state: { readonly provider?: string; readonly model: string; contextBudget?: unknown }, fresh: boolean): T {
  if (deps.contextForModel === undefined || !fresh) return plan;
  const forModel = deps.contextForModel({ provider: state.provider ?? deps.provider, model: state.model });
  if (forModel === undefined) return plan;
  delete state.contextBudget;
  return { ...plan, context: { ...plan.context, ...forModel } };
}
