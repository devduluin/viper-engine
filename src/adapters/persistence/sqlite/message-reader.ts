import type { StoredMessage } from '../../../contracts/state/checkpoints.js';
import { asRow, text } from '../postgres/rows.js';
import type { SqlQueryable } from '../postgres/sql-client.js';
import { decodeMessage } from './message-store.js';
import type { MessageCache } from './message-cache.js';

/** `add` receives rows as they are decoded; a caller inside a transaction holds them back until it commits. */
export interface DecodedMessages {
  readonly cache: MessageCache;
  readonly add: (stored: StoredMessage, chars: number) => void;
}

function decode(value: unknown, decoded: DecodedMessages | undefined): StoredMessage {
  const stored = decodeMessage(value);
  if (decoded !== undefined) {
    const row = asRow(value); const calls = row['tool_calls'];
    decoded.add(stored, text(row, 'content').length + (typeof calls === 'string' ? calls.length : 0));
  }
  return stored;
}

/** The conversation from `cutoff` on. Rows before the first one that is not cached yet are not read or validated again. */
export async function readMessages(tx: SqlQueryable, conversationId: string, cutoff: number,
  decoded?: DecodedMessages): Promise<readonly StoredMessage[]> {
  const known: StoredMessage[] = [];
  let from = cutoff;
  if (decoded !== undefined) {
    const ids = await tx.query('SELECT id, position FROM viper_engine.messages WHERE conversation_id = $1 AND position >= $2 ORDER BY position', [conversationId, cutoff]);
    for (const value of ids.rows) {
      const row = value as { readonly id: string };
      const stored = decoded.cache.get(row.id);
      if (stored === undefined) break;
      known.push(stored); from = stored.position + 1;
    }
  }
  const rest = await tx.query('SELECT * FROM viper_engine.messages WHERE conversation_id = $1 AND position >= $2 ORDER BY position', [conversationId, from]);
  return [...known, ...rest.rows.map(row => decode(row, decoded))];
}
