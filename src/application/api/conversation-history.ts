import type { ApiCall, ApiCursorPort } from '../../contracts/api/control.js';
import { ApiFailure, requireState } from '../../contracts/api/failure.js';
import type { ConversationId } from '../../contracts/identity/ids.js';
import type { TrustedScope } from '../../contracts/identity/scope.js';
import type { MessageStore, StoredMessage } from '../../contracts/state/checkpoints.js';
import { publicMessage } from './projection.js';

type IssueCursor = (direction: 'before' | 'after', position: number) => string;

function readPosition(value: string, direction: 'before' | 'after'): number {
  if (!value.startsWith(`${direction}:`)) throw new ApiFailure('INVALID_CURSOR');
  const position = Number(value.slice(direction.length + 1));
  if (!Number.isSafeInteger(position) || position < 0) throw new ApiFailure('INVALID_CURSOR');
  return position;
}

function publicRows(rows: readonly StoredMessage[]) {
  return rows.filter(row => row.message.role !== 'system').map(row => publicMessage(row.message));
}

export async function readConversationHistory(
  scope: TrustedScope, id: ConversationId, call: ApiCall, store: MessageStore, cursors: ApiCursorPort,
  activePosition: number | undefined,
) {
  if (call.history === 'status') return { messages: [] };
  if (call.history === undefined) return legacyPage(scope, id, call, store, cursors);
  const limit = call.limit ?? 30;
  const issue: IssueCursor = (direction, position) => cursors.issue(scope, 'history', id, `${direction}:${position}`);
  if (call.history === 'after') {
    const after = readPosition(cursors.read(scope, 'history', id, call.cursor!), 'after');
    return appendedPage(scope, id, store, after, limit, activePosition, issue);
  }
  const upper = call.history === 'before'
    ? readPosition(cursors.read(scope, 'history', id, call.cursor!), 'before')
    : (activePosition ?? Number.MAX_SAFE_INTEGER - 1) + 1;
  const found = requireState(await store.read(scope, id, upper, limit + 1, 'desc')).messages;
  const rows = found.slice(0, limit).reverse();
  return {
    messages: publicRows(rows),
    ...tailCursors(rows, found.length > limit, call.history === 'recent', issue),
  };
}

async function appendedPage(
  scope: TrustedScope, id: ConversationId, store: MessageStore, after: number, limit: number,
  activePosition: number | undefined, issue: IssueCursor,
) {
  // Active-run output comes from SSE replay. Include only its initial prompt in history.
  const count = activePosition === undefined ? limit + 1 : Math.min(limit + 1, activePosition - after);
  const found = count < 1 ? [] : requireState(await store.read(scope, id, after, count)).messages;
  const rows = found.slice(0, limit);
  const historyCursor = issue('after', rows.at(-1)?.position ?? after);
  return { messages: publicRows(rows), historyCursor, ...(found.length > limit ? { nextCursor: historyCursor } : {}) };
}

function tailCursors(
  rows: readonly StoredMessage[], hasOlder: boolean, recent: boolean, issue: IssueCursor,
) {
  return {
    ...(recent ? { historyCursor: issue('after', rows.at(-1)?.position ?? 0) } : {}),
    ...(hasOlder ? { olderCursor: issue('before', rows[0]!.position) } : {}),
  };
}

async function legacyPage(scope: TrustedScope, id: ConversationId, call: ApiCall, store: MessageStore, cursors: ApiCursorPort) {
  const after = call.cursor === undefined ? 0 : Number(cursors.read(scope, 'messages', id, call.cursor));
  if (!Number.isSafeInteger(after) || after < 0) throw new ApiFailure('INVALID_CURSOR');
  const limit = call.limit ?? 100;
  const found = requireState(await store.read(scope, id, after, limit + 1)).messages;
  const rows = found.slice(0, limit);
  return { messages: publicRows(rows), ...(found.length > limit ? {
    nextCursor: cursors.issue(scope, 'messages', id, String(rows.at(-1)!.position)),
  } : {}) };
}
