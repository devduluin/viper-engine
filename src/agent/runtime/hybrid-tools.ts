import type { Message, ToolCall } from '../../contracts/messages/message.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import { executeCalls } from '../execution/execute-calls.js';
import type { ToolCallReport } from '../execution/dispatch.js';
import { RunInterrupted } from '../policies/control.js';
import { BudgetExceeded, type BudgetReason, type ExecutionStopReason } from '../policies/limits.js';
import { isAgentTool } from './agent-definitions.js';
import { runAgentCall } from './agent-tools.js';
import { isMemoryTool } from './memory-definitions.js';
import { runMemoryCall } from './memory-tools.js';
import { guardedStop } from './stops.js';
import { continuationPolicy } from './continuation.js';
import type { RunStop, StepContext } from './types.js';

export type AppendMessages = (context: StepContext, messages: readonly Message[]) => Promise<void>;

export function isNativeRuntimeCall(context: StepContext, call: ToolCall): boolean {
  return (context.deps.agents !== undefined && isAgentTool(call.name)) || isMemoryTool(call.name);
}

function partitionBatchCalls(context: StepContext, calls: readonly ToolCall[]) {
  const mcpCalls: ToolCall[] = [];
  const nativeCalls: ToolCall[] = [];
  for (const call of calls) (isNativeRuntimeCall(context, call) ? nativeCalls : mcpCalls).push(call);
  return { mcpCalls, nativeCalls };
}

function unexecutedNativeResult(context: StepContext, call: ToolCall, reason: BudgetReason | ExecutionStopReason | 'approval_required' | undefined): Message {
  const error = reason === 'cancelled'
    ? 'Run cancelled before this call was executed.'
    : reason === 'approval_required'
      ? 'Not executed while another call in this step awaits approval; call again after approval if still needed.'
      : 'Runtime limit prevents further dispatch.';
  return parseMessage({
    id: context.deps.ids.next('message'), role: 'tool', toolCallId: call.id,
    outcome: 'error', content: [{ type: 'json', data: { error } }],
  });
}

async function settleUnexecutedNativeCalls(
  context: StepContext, calls: readonly ToolCall[], reason: BudgetReason | ExecutionStopReason | 'approval_required' | undefined, append: AppendMessages,
): Promise<void> {
  if (calls.length > 0) await append(context, calls.map(call => unexecutedNativeResult(context, call, reason)));
}

async function executeMcpPartition(context: StepContext, calls: readonly ToolCall[], append: AppendMessages) {
  if (calls.length === 0) return { reports: [] as readonly ToolCallReport[], awaitingApproval: false as const };
  const { input, deps } = context;
  const result = await executeCalls(calls, {
    index: context.index, validator: deps.validator, policy: continuationPolicy(context), mcp: deps.mcp,
    runId: input.runId, emit: context.emit, nextMessageId: () => deps.ids.next('message'),
    control: context.control, budget: context.budget,
    ...(deps.beforeToolInvoke === undefined ? {} : { beforeInvoke: deps.beforeToolInvoke }),
  });
  context.state.reports.push(...result.reports);
  await append(context, result.messages);
  if (result.awaitingApproval) return { reports: result.reports, awaitingApproval: true as const, stop: { status: 'waiting_for_approval', reason: 'approval_required' } as const };
  if (result.stopped !== undefined || result.cancelled) {
    const reason = result.stopped ?? 'cancelled';
    return { reports: result.reports, awaitingApproval: false as const, reason, stop: guardedStop(reason, context.state.reports) };
  }
  return { reports: result.reports, awaitingApproval: false as const };
}

async function executeNativeCalls(context: StepContext, calls: readonly ToolCall[], append: AppendMessages) {
  let open = 0;
  for (let index = 0; index < calls.length; index++) {
    const interrupted = context.control.check();
    if (interrupted !== undefined) {
      await settleUnexecutedNativeCalls(context, calls.slice(index), interrupted, append);
      return { open, interrupted };
    }
    const call = calls[index]!;
    try {
      if (isMemoryTool(call.name)) {
        await append(context, [await runMemoryCall(context, call)]);
      } else {
        const settled = await runAgentCall(context, call);
        open = Math.max(0, open + settled.open - settled.cancelled);
        await append(context, [settled.message]);
      }
    } catch (error) {
      if (!(error instanceof BudgetExceeded || error instanceof RunInterrupted)) throw error;
      await settleUnexecutedNativeCalls(context, calls.slice(index), error.reason, append);
      throw error;
    }
  }
  return { open };
}

/**
 * Executes a `tool_calls` batch containing MCP tools, engine-native calls (`agent_*`, `viper_memory_*`), or both.
 * Runs MCP calls first so approval holds stop before mutating sub-agents, then runs native calls sequentially.
 */
export async function executeBatchCalls(
  context: StepContext, calls: readonly ToolCall[], priorReports: readonly ToolCallReport[], append: AppendMessages,
): Promise<RunStop | undefined> {
  const { mcpCalls, nativeCalls } = partitionBatchCalls(context, calls);
  const mcp = await executeMcpPartition(context, mcpCalls, append);
  if (mcp.stop !== undefined) {
    await settleUnexecutedNativeCalls(context, nativeCalls, mcp.awaitingApproval ? 'approval_required' : mcp.reason, append);
    return mcp.stop;
  }
  const native = await executeNativeCalls(context, nativeCalls, append);
  if (native.interrupted !== undefined) return guardedStop(native.interrupted, context.state.reports);
  context.budget.correction([...priorReports, ...mcp.reports]);
  await context.emit({ type: 'batch_finished' });
  return native.open > 0 ? { status: 'waiting_for_agents', reason: 'agents_pending' } : undefined;
}
