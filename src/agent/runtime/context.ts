import { parseMessageHistory } from '../../contracts/messages/history.js';
import { ToolDiscovery } from '../discovery/controller.js';
import { RunBudget } from '../policies/budget.js';
import { RunControl } from '../policies/control.js';
import { resolveRunLimits } from '../policies/limits.js';
import type { StepContext } from './model-step.js';
import type { RunLoopDependencies, RunLoopInput } from './types.js';
import { resolveContextBudget } from '../../contracts/context/budget.js';
import { parseContextCheckpoint } from '../../contracts/context/parse-checkpoint.js';
import { assertContextCheckpoint } from '../context/checkpoint.js';
import { parseRecoveryState } from './recovery-state.js';

function contextState(input: RunLoopInput) {
  const saved = input.resume?.contextCheckpoint;
  if (saved === undefined) return {};
  // Strict on purpose: a changed or forged checkpoint blocks before any dispatch (P07-01). The bounded history window
  // is anchored at the run's prompt (checkpoint-reader), so it cannot shift under a saved checkpoint mid-run.
  const checkpoint = parseContextCheckpoint(saved);
  if (input.context === undefined) throw new Error('Context checkpoint requires its budget');
  assertContextCheckpoint(input, checkpoint, resolveContextBudget(input.context));
  return { contextCheckpoint: checkpoint };
}

function resumeDiscovery(input: RunLoopInput) {
  const saved = input.resume?.toolDiscovery;
  if (saved?.exchanges === undefined) return saved;
  return { ...saved, exchanges: saved.exchanges.filter(e => input.history.messages.some(m => m.id === e.afterMessageId)) };
}

function discoveryFor(input: RunLoopInput) {
  const resume = input.resume;
  const legacy = resume !== undefined && resume.modelCalls > 0 && resume.toolDiscovery === undefined;
  const saved = resumeDiscovery(input);
  const fresh = saved === undefined && (resume?.modelCalls ?? 0) === 0;
  return new ToolDiscovery(input.tools, input.scope, input.runId, legacy ? { mode: 'off' } : input.toolDiscovery,
    saved, fresh ? input.history.messages : undefined, fresh ? input.inheritedTools : undefined);
}

function initialLoopState(input: RunLoopInput) {
  return {
    history: [...input.history.messages], appended: [], reports: [...(input.resume?.reports ?? [])],
    modelCalls: input.resume?.modelCalls ?? 0,
    ...contextState(input),
    ...(input.resume?.recovery === undefined ? {} : { recovery: parseRecoveryState(input.resume.recovery) }),
  };
}

/** Server-owned working context; never reconstruct this object from client JSON. */
export function createLoopContext(input: RunLoopInput, deps: RunLoopDependencies): StepContext {
  if (!Number.isSafeInteger(input.maxModelCalls) || input.maxModelCalls < 1) {
    throw new RangeError('maxModelCalls must be a positive safe integer');
  }
  input = Object.freeze({ ...input, history: Object.freeze({ ...input.history,
    messages: parseMessageHistory(input.history.messages),
  }), instructions: parseMessageHistory(input.instructions ?? []),
    ...(input.context === undefined ? {} : { context: resolveContextBudget(input.context) }) });
  const limits = resolveRunLimits(input.limits);
  const discovery = discoveryFor(input);
  return {
    input, deps, index: discovery.index, discovery,
    control: new RunControl(deps.clock, limits.maxDurationMs, input.deadlineAt, input.signal),
    state: initialLoopState(input),
    budget: new RunBudget(limits, input.scope, input.runId, input.resume?.budget),
    emit: async event => { await deps.onEvent?.(Object.freeze(event)); },
  };
}
