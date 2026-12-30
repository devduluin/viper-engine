import { ApiFailure, requireState } from '../../../contracts/api/failure.js';
import { parseId } from '../../../contracts/identity/ids.js';
import type { Clock, IdGenerator } from '../../../contracts/identity/ports.js';
import type { TrustedScope } from '../../../contracts/identity/scope.js';
import { parseMessage } from '../../../contracts/messages/parse-message.js';
import type { RecallNote } from '../../../contracts/recall/ports.js';
import type { MemoryAuthoringPort, MemoryDelete, MemoryRevise, MemorySave } from '../../../contracts/recall/user-memory.js';
import { createFingerprint } from '../../../shared/fingerprints/fingerprint.js';
import { transactionPool } from '../postgres/journal-commands.js';
import { withTransaction } from '../postgres/sql-client.js';
import type { SqlPool, SqlQueryable } from '../postgres/sql-client.js';
import { asRow, ownerColumns, text } from '../postgres/rows.js';
import { SqliteApiControl } from './api-control.js';
import { SqliteIdempotencyStore } from './idempotency-store.js';
import { SqliteMessageStore } from './message-store.js';
import { duplicateNote } from './recall-queries.js';
import { SqliteRecallStore } from './recall-store.js';
import { SqliteConversationStore } from './run-store.js';

/** The memory scope key a conversation belongs to (e.g. one Telegram group); '' when it has none. */
async function conversationScopeKey(pool: SqlQueryable, scope: TrustedScope, conversationId: string): Promise<string> {
  const result = await pool.query(`SELECT memory_scope_key FROM viper_engine.conversations
    WHERE id = ? AND actor_id = ? AND app_id = ? AND tenant_key = ? AND deleted_at_ms IS NULL`,
  [conversationId, ...ownerColumns(scope)]);
  const row = result.rows[0] === undefined ? undefined : asRow(result.rows[0]);
  const key = row?.['memory_scope_key'];
  return typeof key === 'string' ? key : '';
}

/** '' = account-wide; otherwise the scope key of the conversation that owns the note. */
async function noteScopeKey(pool: SqlQueryable, scope: TrustedScope, noteId: string): Promise<string | undefined> {
  const result = await pool.query(`SELECT scope_key FROM viper_engine.memory_notes
    WHERE id = ? AND actor_id = ? AND app_id = ? AND tenant_key = ?`, [noteId, ...ownerColumns(scope)]);
  return result.rows[0] === undefined ? undefined : text(asRow(result.rows[0]), 'scope_key');
}

export class SqliteUserMemoryStore implements MemoryAuthoringPort {
  constructor(private readonly pool: SqlPool, private readonly clock: Clock, private readonly ids: IdGenerator) {}

  save(scope: TrustedScope, input: MemorySave) {
    return this.mutate(scope, input.requestId, input, async (pool, notes, at) => {
      // A note saved for a conversation scope (e.g. one Telegram group) is only visible inside conversations with
      // the same key. A conversation without a key (a private chat) cannot own a scoped note.
      let scopeKey = '';
      if (input.scopeConversationId !== undefined) {
        scopeKey = await conversationScopeKey(pool, scope, input.scopeConversationId);
        if (scopeKey === '') throw new ApiFailure('INVALID_REQUEST');
      }
      if (input.noteId === undefined) {
        const duplicate = await duplicateNote(pool, scope, input.text, scopeKey);
        if (duplicate !== undefined) return duplicate;
      }
      const source = await this.sources(pool, scope, input.text, at);
      const note = input.noteId === undefined
        ? requireState(await notes.create(scope, this.ids.next('note'), source.source, at, scopeKey))
        : requireState(await notes.correct(scope, input.noteId, input.expectedRevision ?? 0, source.source, at));
      await new SqliteApiControl(pool).deleteConversation(scope, source.conversationId, at);
      return note;
    });
  }

  /** The agent may change or drop only the notes scoped to the conversation it is talking in. */
  revise(scope: TrustedScope, conversationId: string, input: MemoryRevise) {
    return this.mutate(scope, input.requestId, { ...input, conversationId }, async (pool, notes, at) => {
      const current = requireState(await notes.get(scope, parseId('note', input.noteId)));
      const scopeKey = await conversationScopeKey(pool, scope, conversationId);
      const owner = await noteScopeKey(pool, scope, input.noteId);
      if (current.status !== 'active' || scopeKey === '' || owner === undefined || owner !== scopeKey) throw new ApiFailure('NOT_FOUND');
      if (input.text === undefined) return requireState(await notes.delete(scope, input.noteId, current.revision, at));
      const source = await this.sources(pool, scope, input.text, at);
      const note = requireState(await notes.correct(scope, input.noteId, current.revision, source.source, at));
      await new SqliteApiControl(pool).deleteConversation(scope, source.conversationId, at);
      return note;
    });
  }

  delete(scope: TrustedScope, id: string, input: MemoryDelete) {
    return this.mutate(scope, input.requestId, { ...input, noteId: id }, async (_pool, notes, at) =>
      requireState(await notes.delete(scope, id, input.expectedRevision, at)));
  }

  /** An immutable user message in its own (archived) conversation is the note's source text. */
  private async sources(pool: SqlPool, scope: TrustedScope, textValue: string, at: number) {
    const conversationId = this.ids.next('conversation');
    const messageId = this.ids.next('message');
    requireState(await new SqliteConversationStore(pool).create(scope, { id: conversationId, title: 'User memory source', at }));
    const message = parseMessage({ id: messageId, role: 'user', content: [{ type: 'text', text: textValue }] });
    requireState(await new SqliteMessageStore(pool).append(scope, conversationId, { expectedRevision: 1, at, messages: [message] }));
    return { conversationId, source: { conversationId, messageId } };
  }

  private mutate(scope: TrustedScope, key: string, payload: object,
    work: (pool: SqlPool, notes: SqliteRecallStore, at: number) => Promise<RecallNote>) {
    return withTransaction(this.pool, async tx => {
      const pool = transactionPool(tx);
      const notes = new SqliteRecallStore(pool);
      const at = this.clock.now();
      const idempotency = new SqliteIdempotencyStore(pool);
      const request = { operation: 'memory.author', key,
        fingerprint: createFingerprint(payload, { domain: 'viper.user-memory', version: '1' }) };
      const claim = requireState(await idempotency.begin(scope, { ...request, at, ttlMs: 86400000 }));
      if (claim.status === 'replay') return requireState(await notes.get(scope, parseId('note', claim.resourceRef)));
      if (claim.status !== 'started') throw new ApiFailure('REVISION_CONFLICT');
      const note = await work(pool, notes, at);
      requireState(await idempotency.complete(scope, { ...request, claimId: claim.claimId, resourceRef: note.noteId }));
      return note;
    });
  }
}
