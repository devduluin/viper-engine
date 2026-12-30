import type { UserMemoryPort, MemoryAuthoringPort, MemorySave, MemoryDelete, MemoryRevise } from '../../contracts/recall/user-memory.js';
import type { TrustedScope } from '../../contracts/identity/scope.js';
import { assertTrustedScope } from '../../contracts/identity/scope.js';
import { parseId } from '../../contracts/identity/ids.js';
import { parseRevision } from '../../contracts/state/result.js';
import { ApiFailure } from '../../contracts/api/failure.js';
import { recallQuery } from '../../contracts/recall/validation.js';
import type { EngineRecall } from './service.js';

/**
 * Only explicit authenticated authoring becomes a note; model proposals cannot invoke these writes.
 * A note saved with `scopeConversationId` belongs to that conversation's memory scope (e.g. one Telegram group)
 * and is only listed/searched inside it; `revise` exists for the agent to change or drop such notes on request
 * from that conversation and never touches account-wide notes.
 */
export class UserMemory implements UserMemoryPort {
  constructor(private readonly recall: EngineRecall, private readonly authoring: MemoryAuthoringPort) {}
  list(scope: TrustedScope, query?: string, conversationId?: string) {
    assertTrustedScope(scope); return this.recall.notes(scope, { limit: 50, ...(query === undefined ? {} : { query: validQuery(query) }),
      ...(conversationId === undefined ? {} : { conversationId: validConversation(conversationId) }) });
  }
  search(scope: TrustedScope, query: string, conversationId?: string) {
    assertTrustedScope(scope); return this.recall.relevantNotes(scope, { query: validQuery(query), limit: 5, maxBytes: 4096,
      ...(conversationId === undefined ? {} : { conversationId: validConversation(conversationId) }) });
  }
  save(scope: TrustedScope, input: MemorySave) {
    assertTrustedScope(scope);
    const text = input.text.trim();
    if (text.length === 0 || new TextEncoder().encode(text).byteLength > 8192) throw new ApiFailure('INVALID_REQUEST');
    parseId('message', input.requestId);
    if (input.noteId === undefined && input.expectedRevision !== undefined) throw new ApiFailure('INVALID_REQUEST');
    if (input.noteId !== undefined) {
      parseId('note', input.noteId);
      if (input.expectedRevision === undefined) throw new ApiFailure('INVALID_REQUEST');
      parseRevision(input.expectedRevision);
    }
    if (input.scopeConversationId !== undefined) validConversation(input.scopeConversationId);
    return this.authoring.save(scope, { ...input, text });
  }
  delete(scope: TrustedScope, id: string, input: MemoryDelete) {
    assertTrustedScope(scope); parseId('note', id); parseId('message', input.requestId); parseRevision(input.expectedRevision);
    return this.authoring.delete(scope, id, input);
  }
  revise(scope: TrustedScope, conversationId: string, input: MemoryRevise) {
    assertTrustedScope(scope); parseId('note', input.noteId); parseId('message', input.requestId);
    const text = input.text?.trim();
    if (text !== undefined && (text.length === 0 || new TextEncoder().encode(text).byteLength > 8192)) throw new ApiFailure('INVALID_REQUEST');
    return this.authoring.revise(scope, validConversation(conversationId),
      { noteId: input.noteId, requestId: input.requestId, ...(text === undefined ? {} : { text }) });
  }
}
function validQuery(query: string) {
  try { return recallQuery(query); } catch { throw new ApiFailure('INVALID_REQUEST'); }
}
function validConversation(id: string) {
  try { return parseId('conversation', id); } catch { throw new ApiFailure('INVALID_REQUEST'); }
}
