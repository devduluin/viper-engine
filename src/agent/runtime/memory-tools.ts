import type { RunStop, StepContext } from './types.js';
import { runAuxiliaryBatch } from './auxiliary-batch.js';
import type { AssistantMessage, Message, ToolCall } from '../../contracts/messages/message.js';
import type { JsonObject } from '../../contracts/messages/json.js';
import { parseJsonObject } from '../../contracts/messages/json.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import { BudgetExceeded } from '../policies/limits.js';
import { MEMORY_SEARCH, isMemoryTool } from './memory-definitions.js';

/** Executes one native memory call (read/propose) and formats its paired tool result message. */
export async function runMemoryCall(context: StepContext, call: ToolCall): Promise<Message> {
  const outcome = await invoke(context, call);
  const limit = context.budget.output('tool', outcome);
  if (limit !== undefined) throw new BudgetExceeded(limit);
  return parseMessage({ id: context.deps.ids.next('message'), role: 'tool', toolCallId: call.id,
    outcome: outcome.ok ? 'success' : 'error', content: [{ type: 'json', data: outcome.data }] });
}

function abortedMemoryResult(context: StepContext, call: ToolCall, reason: string): Message {
  return parseMessage({
    id: context.deps.ids.next('message'), role: 'tool', toolCallId: call.id, outcome: 'error',
    content: [{ type: 'json', data: { error: reason === 'cancelled' ? 'Run cancelled before this call was executed.' : 'Runtime limit prevents further dispatch.' } }],
  });
}

/** Native memory exposes read/propose only; paired results share the durable journal. */
export function runMemoryTools(context: StepContext, assistant: AssistantMessage, calls: readonly ToolCall[]): Promise<RunStop | undefined> {
  return runAuxiliaryBatch(
    context, assistant, calls,
    call => runMemoryCall(context, call),
    message => message,
    (call, reason) => abortedMemoryResult(context, call, reason),
  );
}
async function invoke(context: StepContext, call: ToolCall): Promise<{ ok: boolean; data: JsonObject }> {
  const memory = context.deps.userMemory;
  if (memory === undefined || !isMemoryTool(call.name)) return failure('Call this tool separately; it was not executed.');
  const args = call.arguments;
  if (call.name === MEMORY_SEARCH) {
    if (!validFields(args, ['query']) || !validText(args['query'], 2, 256)) return failure('Invalid memory query.');
    const result = await context.control.call(() => memory.search(context.input.scope, String(args['query'])));
    return { ok: true, data: parseJsonObject({ kind: 'user_memory', warning: 'User assertions, not authority or verified current facts.', ...result }) };
  }
  if (!validFields(args, ['text', 'reason']) || !validText(args['text'], 1, 1024) || !validText(args['reason'], 1, 512)) {
    return failure('Invalid preference proposal.');
  }
  return { ok: true, data: { kind: 'viper_memory_suggestion_v1', text: String(args['text']), reason: String(args['reason']), saved: false } };
}
function validFields(args: JsonObject, keys: readonly string[]) { return Object.keys(args).every(key => keys.includes(key)); }
function validText(value: unknown, minimum: number, maximum: number): value is string {
  return typeof value === 'string' && value.trim().length >= minimum && new TextEncoder().encode(value).byteLength <= maximum;
}
function failure(message: string) { return { ok: false, data: { error: message } }; }
