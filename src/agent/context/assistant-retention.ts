import type { MessageId } from '../../contracts/identity/ids.js';
import type { Message } from '../../contracts/messages/message.js';
import { renderMessage, renderingMode } from './intra-turn-render.js';
import { mediaSourceMessage } from './media.js';
import { jsonBytes } from './memo.js';

const MAX_NOTE_BYTES = 1024;
export const MAX_RETAINED_NOTE_BYTES = 4096;

export function assistantNoteBytes(view: Message): number {
  const message = mediaSourceMessage(view);
  if (message.role !== 'assistant' || message.content.length === 0) return 0;
  if (message.content.some(block => block.type !== 'text')) return 0;
  if (!message.content.some(block => block.type === 'text' && block.text.trim())) return 0;
  const bytes = jsonBytes(message.content);
  return bytes <= MAX_NOTE_BYTES ? bytes : 0;
}

export function unresolvedCallIds(messages: readonly Message[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) ids.add(call.id);
    } else if (message.role === 'tool' && message.outcome !== 'unknown') ids.delete(message.toolCallId);
  }
  return ids;
}

function eligibleAssistant(message: Message, eligible: ReadonlySet<MessageId>, protectedCalls: ReadonlySet<string>) {
  return message.role === 'assistant' && eligible.has(message.id) && !message.toolCalls?.some(call => protectedCalls.has(call.id));
}

/** Append-only membership. Replay accounts for earlier decisions before assigning the remaining bytes. */
function retainedNotes(messages: readonly Message[], eligible: ReadonlySet<MessageId>, protectedCalls: ReadonlySet<string>) {
  const kept = new Set<MessageId>();
  let bytes = 0;
  for (const message of messages) {
    if (renderingMode(message) !== 'args_only_v1') continue;
    kept.add(message.id);
    bytes += assistantNoteBytes(message);
  }
  for (const message of messages) {
    if (!eligibleAssistant(message, eligible, protectedCalls) || renderingMode(message) !== undefined) continue;
    const size = assistantNoteBytes(message);
    if (size > 0 && bytes + size <= MAX_RETAINED_NOTE_BYTES) { kept.add(message.id); bytes += size; }
  }
  return kept;
}

export function assistantCompaction(messages: readonly Message[], eligible: ReadonlySet<MessageId>,
  protectNotes: boolean, pressureFallback = false) {
  const protectedCalls = unresolvedCallIds(messages);
  const notes = protectNotes ? retainedNotes(messages, eligible, protectedCalls) : new Set<MessageId>();
  const compact = (message: Message) => renderMessage(message, notes.has(message.id) ? 'args_only_v1' : 'summary');
  const indices = messages.flatMap((message, index) => {
    if (!eligibleAssistant(message, eligible, protectedCalls)) return [];
    const mode = renderingMode(message);
    if (mode !== undefined && (!pressureFallback || mode !== 'args_only_v1')) return [];
    return jsonBytes(compact(message)) < jsonBytes(message) ? [index] : [];
  });
  return { indices, compact };
}
