import type { ContextBudget } from '../../contracts/context/budget.js';
import { resolveContextBudget } from '../../contracts/context/budget.js';
import type { ContextCheckpoint } from '../../contracts/context/checkpoint.js';
import { parseContextCheckpoint } from '../../contracts/context/parse-checkpoint.js';
import { parseJsonObject } from '../../contracts/messages/json.js';
import type { JsonObject } from '../../contracts/messages/json.js';
import type { RunCheckpoint } from '../../contracts/state/checkpoints.js';
import { assertContextCheckpoint } from '../../agent/context/checkpoint.js';
import type { RunLoopInput } from '../../agent/runtime/types.js';
import type { ToolDiscoveryState } from '../../contracts/discovery/state.js';

export interface DurableContextState { contextBudget?: ContextBudget; contextCheckpoint?: ContextCheckpoint; toolDiscovery?: ToolDiscoveryState }
export function savedContext(value: JsonObject): DurableContextState {
  return { ...(value['contextBudget'] === undefined ? {} : { contextBudget: resolveContextBudget(parseJsonObject(value['contextBudget'])) }),
    ...(value['contextCheckpoint'] === undefined ? {} : { contextCheckpoint: parseContextCheckpoint(value['contextCheckpoint']) }) };
}
export function contextPlan(state: DurableContextState, plan: Pick<RunLoopInput, 'context'>, cp: RunCheckpoint, cancelled = false) {
  if (cancelled) { delete state.contextBudget; delete state.contextCheckpoint; return {}; }
  if (state.contextBudget === undefined && plan.context !== undefined) state.contextBudget = resolveContextBudget(plan.context);
  const first = contextAnchor(state, cp);
  return { ...(state.contextBudget === undefined ? {} : { context: state.contextBudget }),
    ...(first === undefined ? {} : { contextStartMessageId: first }) };
}
function contextAnchor(state: DurableContextState, cp: RunCheckpoint) {
  if (state.contextCheckpoint !== undefined) return state.contextCheckpoint.preserveFromMessageId;
  const ids = new Set(cp.runMessageIds); const index = cp.history.findIndex(message => ids.has(message.id));
  if (index < 0) return undefined;
  return [...cp.history.slice(0, index + 1)].reverse().find(message => message.role === 'user')?.id ?? cp.history[index]?.id;
}
function reusable(state: DurableContextState & { readonly provider?: string; readonly model: string },
  prior: RunCheckpoint['priorContext']): prior is NonNullable<RunCheckpoint['priorContext']> {
  return prior !== undefined && state.contextCheckpoint === undefined && prior.model === state.model && prior.provider === state.provider;
}

/**
 * Start a new run on the previous run's exact context view, so the provider prefix cache survives the user's next message.
 * Purely an optimisation: any mismatch (other model, edited or slid history, unresolved work) leaves the run on a fresh context.
 */
export function inheritContext(state: DurableContextState & { readonly provider?: string; readonly model: string }, cp: RunCheckpoint,
  identity: Pick<RunLoopInput, 'scope' | 'conversationId' | 'runId' | 'contextStartMessageId'>,
  run: { readonly cancelled: boolean; readonly isolated: boolean }): void {
  if (run.cancelled || run.isolated) return;
  const prior = cp.priorContext; const anchor = identity.contextStartMessageId;
  if (anchor === undefined || state.contextBudget === undefined || !reusable(state, prior)) return;
  try {
    const saved = parseContextCheckpoint(prior.checkpoint);
    const adopted = Object.freeze({ ...saved, runId: identity.runId, preserveFromMessageId: anchor, sourceRunId: saved.sourceRunId ?? saved.runId });
    const history = { scope: identity.scope, conversationId: identity.conversationId, messages: cp.history };
    assertContextCheckpoint({ ...identity, history }, adopted, state.contextBudget);
    state.contextCheckpoint = adopted;
  } catch { /* not reusable: the run prepares its own context */ }
}
export function resumeContext(state: DurableContextState) {
  return { ...(state.contextCheckpoint === undefined ? {} : { contextCheckpoint: state.contextCheckpoint }),
    ...(state.toolDiscovery === undefined ? {} : { toolDiscovery: state.toolDiscovery }) };
}
