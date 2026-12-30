import type { TrustedScope } from '../identity/scope.js';
import type { RecallNote, RecallPage } from './ports.js';

export interface MemorySave {
  readonly text: string; readonly requestId: string;
  readonly noteId?: string; readonly expectedRevision?: number;
  /** Conversation whose memory scope owns the new note (e.g. one Telegram group); absent = the whole account. */
  readonly scopeConversationId?: string;
}
/** A revision of a conversation-scoped note: `text` replaces it, no text deletes it. Account-wide notes never reach here. */
export interface MemoryRevise { readonly noteId: string; readonly requestId: string; readonly text?: string }
export interface MemoryDelete { readonly requestId: string; readonly expectedRevision: number }
export interface UserMemoryPort {
  list(scope: TrustedScope, query?: string, conversationId?: string): Promise<RecallPage<RecallNote>>;
  search(scope: TrustedScope, query: string, conversationId?: string): Promise<RecallPage<RecallNote>>;
  save(scope: TrustedScope, input: MemorySave): Promise<RecallNote>;
  delete(scope: TrustedScope, id: string, input: MemoryDelete): Promise<RecallNote>;
  revise(scope: TrustedScope, conversationId: string, input: MemoryRevise): Promise<RecallNote>;
}
export type MemoryAuthoringPort = Pick<UserMemoryPort, 'save' | 'delete' | 'revise'>;
