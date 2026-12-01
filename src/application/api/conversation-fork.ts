import type { ApiCall, ApiStores } from '../../contracts/api/control.js';
import { ApiFailure, requireState } from '../../contracts/api/failure.js';
import type { TrustedScope } from '../../contracts/identity/scope.js';
import { parseId, type ConversationId } from '../../contracts/identity/ids.js';
import type { Message } from '../../contracts/messages/message.js';
import type { ApiOptions } from './options.js';

const PAGE = 500;
const MAX_MESSAGES = 5000;
const BRANCH_PREFIX = 'Cabang · ';

/**
 * POST /api/v1/conversations/{id}/fork (conversation branching). Copies the history up to and including
 * `untilMessageId` into a new conversation of the same owner, in one transaction; the source is never changed.
 * The cut must be a final answer (an assistant message without tool calls), so the branch never starts with a
 * tool call waiting for its result. Copies get new ids and no run: the branch's next run reads them as history.
 */
export async function forkConversation(scope: TrustedScope, call: ApiCall, options: ApiOptions) {
  const source = parseId('conversation', call.resourceId);
  const until = typeof call.body['untilMessageId'] === 'string' ? call.body['untilMessageId'] : '';
  return options.database.transaction(async stores => {
    const record = requireState(await stores.conversations.get(scope, source));
    const history = await historyUntil(stores, scope, source, until);
    const at = options.clock.now();
    const title = branchTitle(call.body['title'], record.title);
    const created = requireState(await stores.conversations.create(scope, { id: options.ids.next('conversation'), at, title }));
    const copies = history.map(message => ({ ...message, id: options.ids.next('message') }) as Message);
    const appended = requireState(await stores.messages.append(scope, created.id, { expectedRevision: created.revision, at, messages: copies, imported: true }));
    return { schemaVersion: 1, conversationId: created.id, revision: appended.revision, forkedFrom: source,
      untilMessageId: until, copied: copies.length, title };
  });
}

/** Messages from the start through `until` (inclusive); refuses an unknown id or a cut in the middle of a tool step. */
async function historyUntil(stores: ApiStores, scope: TrustedScope, id: ConversationId, until: string): Promise<Message[]> {
  const kept: Message[] = [];
  for (let after = 0; kept.length < MAX_MESSAGES;) {
    const page = requireState(await stores.messages.read(scope, id, after, PAGE));
    for (const row of page.messages) {
      if (row.message.role !== 'system') kept.push(row.message);
      if (row.message.id === until) return finalCut(row.message, kept);
      after = row.position;
    }
    if (page.messages.length < PAGE) break;
  }
  throw new ApiFailure(kept.length >= MAX_MESSAGES ? 'INVALID_STATE' : 'NOT_FOUND');
}

function finalCut(message: Message, kept: Message[]): Message[] {
  if (message.role !== 'assistant' || (message.toolCalls?.length ?? 0) > 0) throw new ApiFailure('INVALID_REQUEST');
  return kept;
}

function branchTitle(given: unknown, source: string | undefined): string {
  if (typeof given === 'string' && given.trim() !== '') return given.trim().slice(0, 200);
  return `${BRANCH_PREFIX}${(source ?? 'Percakapan').replace(/^Cabang · /, '')}`.slice(0, 200);
}
