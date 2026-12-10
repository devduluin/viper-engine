import type { AssistantMessage, Message, ToolCall } from '../../contracts/messages/message.js';
import type { StepContext, RunStop } from './types.js';
import { RunInterrupted } from '../policies/control.js';
import { BudgetExceeded, type ExecutionStopReason } from '../policies/limits.js';
import { guardedStop } from './stops.js';

/** Runs an auxiliary tool batch (sub-agents, memory, client), keeping assistant/tool history paired under interrupts or budget limits. */
export async function runAuxiliaryBatch<T>(
  context: StepContext,
  assistant: AssistantMessage,
  calls: readonly ToolCall[],
  execute: (call: ToolCall) => Promise<T>,
  onSuccess: (settled: T) => Message,
  onAbort: (call: ToolCall, reason: string) => Message,
): Promise<RunStop | undefined> {
  const results: Message[] = [];
  let stopped: ExecutionStopReason | undefined;
  let caught: unknown;
  for (let i = 0; i < calls.length; i++) {
    const check = context.control.check();
    if (check !== undefined) {
      stopped = check;
      for (const pending of calls.slice(i)) results.push(onAbort(pending, check));
      break;
    }
    try {
      results.push(onSuccess(await execute(calls[i]!)));
    } catch (error) {
      if (!(error instanceof BudgetExceeded || error instanceof RunInterrupted)) throw error;
      caught = error;
      for (const pending of calls.slice(i)) results.push(onAbort(pending, error.reason));
      break;
    }
  }
  const messages = [assistant, ...results];
  context.state.history.push(...messages);
  context.state.appended.push(...messages);
  await context.emit({ type: 'client_tools_completed', messages });
  if (caught !== undefined) throw caught;
  return stopped === undefined ? undefined : guardedStop(stopped, context.state.reports);
}
