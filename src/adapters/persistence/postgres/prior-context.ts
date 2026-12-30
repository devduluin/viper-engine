import type { TrustedScope } from '../../../contracts/identity/scope.js';
import type { RunId } from '../../../contracts/identity/ids.js';
import type { JsonObject } from '../../../contracts/messages/json.js';
import type { InheritContext, PriorContext } from '../../../contracts/state/checkpoints.js';
import { asRow, integer, ownerColumns } from './rows.js';
import type { SqlQueryable } from './sql-client.js';

/** A kept window may hold up to this many times the configured user turns before it slides again (one cache miss). */
const STICKY_WINDOW_FACTOR = 2;

export interface PriorRow { readonly state: JsonObject; readonly endedAt: number }

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The previous run's saved context when the host accepts it; unreadable state simply means nothing to inherit. */
function acceptedPrior(row: PriorRow | undefined, inherit: InheritContext | undefined): PriorContext | undefined {
  if (row === undefined || inherit === undefined) return undefined;
  const { state, endedAt } = row;
  const model = optionalText(state['model']); const checkpoint = state['contextCheckpoint'];
  if (model === undefined || checkpoint === undefined) return undefined;
  const provider = optionalText(state['provider']); const first = optionalText(state['historyWindowFirst']);
  const identity = { model, endedAt, ...(provider === undefined ? {} : { provider }) };
  if (!inherit(identity)) return undefined;
  return Object.freeze({ ...identity, checkpoint, ...(first === undefined ? {} : { historyWindowFirst: first }) });
}

/**
 * Where an inheriting run starts its history: the previous run's first message while the window stays within bounds,
 * so the cached prefix is byte-identical. `natural` is the start the configured limit alone would give.
 */
async function stickyStart(tx: SqlQueryable, conversationId: string, natural: number, limit: number,
  prior: PriorContext | undefined): Promise<number> {
  if (limit <= 0 || prior?.historyWindowFirst === undefined) return natural;
  const found = await tx.query('SELECT position FROM viper_engine.messages WHERE conversation_id = $1 AND id = $2',
    [conversationId, prior.historyWindowFirst]);
  if (found.rows.length === 0) return natural;
  const start = integer(asRow(found.rows[0]), 'position');
  if (start >= natural) return natural;
  const users = await tx.query(`SELECT count(*) AS users FROM viper_engine.messages
    WHERE conversation_id = $1 AND position >= $2 AND role = 'user'`, [conversationId, start]);
  return Number(asRow(users.rows[0])['users']) <= limit * STICKY_WINDOW_FACTOR ? start : natural;
}

/** First load only: the accepted previous context plus the history start that keeps its prefix. */
export async function inheritedWindow(tx: SqlQueryable, conversationId: string, window: { readonly natural: number; readonly limit: number },
  inherit: InheritContext | undefined, readPrior: () => Promise<PriorRow | undefined>): Promise<{ readonly cutoff: number; readonly prior?: PriorContext }> {
  const prior = inherit === undefined ? undefined : acceptedPrior(await readPrior(), inherit);
  if (prior === undefined) return { cutoff: window.natural };
  return { cutoff: await stickyStart(tx, conversationId, window.natural, window.limit, prior), prior };
}

export function priorParameters(scope: TrustedScope, conversationId: string, runId: RunId): unknown[] {
  return [conversationId, runId, ...ownerColumns(scope)];
}
