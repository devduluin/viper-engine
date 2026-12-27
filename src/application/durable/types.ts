import type { TrustedScope } from '../../contracts/identity/scope.js';
import type { RunCheckpoint, CheckpointReader, PriorRunIdentity } from '../../contracts/state/checkpoints.js';
import type { RunJournal } from '../../contracts/state/journal.js';
import type { RunLeaseStore, RunClaim } from '../../contracts/state/leases.js';
import type { RunStore } from '../../contracts/state/ports.js';
import type { RunSteeringReader } from '../../contracts/state/steering.js';
import type { RunLoopDependencies, RunLoopInput } from '../../agent/runtime/types.js';
import type { McpToolRef } from '../../contracts/mcp/identity.js';
import type { JsonObject } from '../../contracts/messages/json.js';

export interface DurableDriverDependencies extends RunLoopDependencies {
  readonly leases: RunLeaseStore; readonly runs: RunStore; readonly checkpoints: CheckpointReader; readonly journal: RunJournal;
  readonly sharedTaskTokenBudget?: boolean;
  /** Mid-run user messages queued by the API; absent = steering off (waiting inputs are discarded at stop). */
  readonly steeringInputs?: RunSteeringReader;
  /** Trusted server composition refreshes authorized tools and instructions for this owner. */
  readonly configure: (scope: TrustedScope, checkpoint: RunCheckpoint) => Promise<Omit<RunLoopInput,
    'scope' | 'conversationId' | 'runId' | 'history' | 'resume' | 'signal'> & { readonly isolatedText?: boolean }>;
  readonly provider: string;
  readonly resolveRunModel?: ((pinned?: { readonly provider: string; readonly model: string }, runId?: RunClaim['runId']) => {
    readonly provider: string; readonly model: string; readonly gateway: RunLoopDependencies['model'];
  } | Promise<{ readonly provider: string; readonly model: string; readonly gateway: RunLoopDependencies['model'] }>) | undefined;
  readonly leaseMs?: number;
  readonly heartbeatMs?: number;
  /** Approval proposal lifetime in ms (positive safe integer, default 60000); checked when the driver is built. */
  readonly approvalTtlMs?: number;
  /** Host scheduling runs before release; callbacks must not dispatch tools or relax fencing. */
  readonly onDeliveryFailure?: (claim: RunClaim, error: unknown) => Promise<void>;
  /**
   * Context budget for the model a run is pinned to (its window differs per model). Read on the run's first delivery,
   * after the model is bound, and persisted with the run; it overrides the static configured budget.
   */
  readonly contextForModel?: (model: { readonly provider?: string; readonly model: string }) => Partial<import('../../contracts/context/budget.js').ContextBudget> | undefined;
  /**
   * Prompt-cache reuse across runs: accept the previous run's context (same cut, same rendering) for a new run in the
   * same conversation. Only applied when provider and model match and the context still validates; absent = off.
   */
  readonly inheritContext?: (prior: PriorRunIdentity, now: number) => boolean;
  /**
   * A call was cut off (crash, lost lease) and its outcome is unknown. True = tell the model and go on; the call itself
   * is never repeated. Absent or false = the run stops.
   */
  readonly continueAfterUnknown?: (tool: McpToolRef, args: JsonObject) => boolean;
  /** Sub-agents (PLAN-SUBAGENTS): absent = off. */
  readonly subAgents?: import('../../contracts/api/sub-agents.js').SubAgentOptions;
  /** Optional process-local cancellation subscription so active runs abort without waiting for the next heartbeat. */
  readonly subscribeCancel?: (runId: RunClaim['runId'], listener: () => void) => () => void;
}

export type DriverResult =
  | { readonly kind: 'idle' }
  | { readonly kind: 'yielded'; readonly runId: RunClaim['runId'] }
  | { readonly kind: 'settled'; readonly runId: RunClaim['runId']; readonly status: string; readonly reason: string };
