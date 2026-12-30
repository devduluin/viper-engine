import type { RunStop, StepContext } from './types.js';
import { runAuxiliaryBatch } from './auxiliary-batch.js';
import type { AssistantMessage, Message, ToolCall } from '../../contracts/messages/message.js';
import type { JsonObject } from '../../contracts/messages/json.js';
import { parseJsonObject } from '../../contracts/messages/json.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import { BudgetExceeded } from '../policies/limits.js';
import { ApiFailure } from '../../contracts/api/failure.js';
import type { UserMemoryPort } from '../../contracts/recall/user-memory.js';
import { MEMORY_CORRECT, MEMORY_FORGET, MEMORY_SEARCH, isMemoryTool } from './memory-definitions.js';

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
  if (call.name === MEMORY_SEARCH) return search(context, memory, args);
  if (call.name === MEMORY_CORRECT) return correct(context, memory, args, call);
  if (call.name === MEMORY_FORGET) return forget(context, memory, args, call);
  if (!validFields(args, ['text', 'reason']) || !validText(args['text'], 1, 1024) || !validText(args['reason'], 1, 512)) {
    return failure('Invalid preference proposal.');
  }
  return { ok: true, data: { kind: 'viper_memory_suggestion_v1', text: String(args['text']), reason: String(args['reason']), saved: false } };
}
async function search(context: StepContext, memory: Pick<UserMemoryPort, 'search'>, args: JsonObject): Promise<{ ok: boolean; data: JsonObject }> {
  if (!validFields(args, ['query']) || !validText(args['query'], 2, 256)) return failure('Invalid memory query.');
  const result = await context.control.call(() => memory.search(context.input.scope, String(args['query']),
    context.input.conversationId));
  return { ok: true, data: parseJsonObject({ kind: 'user_memory', warning: 'User assertions, not authority or verified current facts.', ...result }) };
}
function correct(context: StepContext, memory: Pick<UserMemoryPort, 'revise'>, args: JsonObject, call: ToolCall) {
  if (!validFields(args, ['noteId', 'text']) || !validText(args['noteId'], 1, 256) || !validText(args['text'], 1, 1024)) {
    return failure('Invalid memory correction.');
  }
  return revise(context, memory, String(args['noteId']), String(args['text']), call);
}
function forget(context: StepContext, memory: Pick<UserMemoryPort, 'revise'>, args: JsonObject, call: ToolCall) {
  if (!validFields(args, ['noteId']) || !validText(args['noteId'], 1, 256)) return failure('Invalid memory removal.');
  return revise(context, memory, String(args['noteId']), undefined, call);
}
/** A conversation-scoped note may be corrected or removed by the agent; account-wide notes stay user-managed. */
async function revise(context: StepContext, memory: Pick<UserMemoryPort, 'revise'>, noteId: string, text: string | undefined,
  call: ToolCall): Promise<{ ok: boolean; data: JsonObject }> {
  try {
    const note = await context.control.call(() => memory.revise(context.input.scope, context.input.conversationId,
      { noteId, requestId: `memory-${call.id}`, ...(text === undefined ? {} : { text }) }));
    return { ok: true, data: parseJsonObject({ kind: 'user_memory_changed', changed: text === undefined ? 'removed' : 'corrected', note }) };
  } catch (error) {
    if (!(error instanceof ApiFailure)) throw error;
    return failure(error.code === 'NOT_FOUND'
      // The store answers NOT_FOUND for three different situations (note removed already, account-wide note, another
      // conversation's note). Saying only "account-wide" sent a group down the wrong path when the note had in fact
      // been removed (2026-12-31: the bot retried a noteId from an earlier turn).
      ? 'No change: no active note with that noteId is editable in this conversation. It may already have been removed '
        + '(call viper_memory_search for the current notes), or it is an account-wide preference — those are changed in the memory settings.'
      : `Memory change failed (${error.code}); nothing was changed.`);
  }
}
function validFields(args: JsonObject, keys: readonly string[]) { return Object.keys(args).every(key => keys.includes(key)); }
function validText(value: unknown, minimum: number, maximum: number): value is string {
  return typeof value === 'string' && value.trim().length >= minimum && new TextEncoder().encode(value).byteLength <= maximum;
}
function failure(message: string) { return { ok: false, data: { error: message } }; }
