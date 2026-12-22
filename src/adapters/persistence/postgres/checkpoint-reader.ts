import type { RunId } from '../../../contracts/identity/ids.js';
import type { TrustedScope } from '../../../contracts/identity/scope.js';
import type { CheckpointReader, InheritContext, PriorContext, RunCheckpoint, StoredMessage } from '../../../contracts/state/checkpoints.js';
import { checkOwnership } from '../../../contracts/state/owner.js';
import { stateConflict, stateOk } from '../../../contracts/state/result.js';
import type { StateResult } from '../../../contracts/state/result.js';
import { MESSAGE_COLUMNS, storedMessage } from './message-rows.js';
import { NOT_FOUND } from './run-lock.js';
import {
  APPROVAL_COLUMNS, approvalRecord, asRow, integer, ownerColumns, RUN_COLUMNS, runRecord, TOOL_CALL_COLUMNS, toolCallRecord,
} from './rows.js';
import type { SqlPool, SqlQueryable } from './sql-client.js';
import { withSnapshot } from './sql-client.js';
import { parseJsonObject } from '../../../contracts/messages/json.js';
import type { JsonObject } from '../../../contracts/messages/json.js';
import { runUsage } from './run-usage.js';
import { inheritedWindow, priorParameters } from './prior-context.js';
import type { PriorRow } from './prior-context.js';

const DEFAULT_MAX_MESSAGES = 10_000;

/** Host setting (VIPER_MAX_CHAT_BUBBLES / VIPER_MAX_HISTORY_MESSAGES): user turns kept in the model's history; 0 = all. */
export function historyBubbleLimit(): number {
  const limit = parseInt(process.env['VIPER_MAX_CHAT_BUBBLES'] || process.env['VIPER_MAX_HISTORY_MESSAGES'] || '0', 10);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : 0;
}

/**
 * The last `limit` user turns up to and including the run's prompt, plus everything the run produced. Anchored at the
 * prompt, the window never moves while the run works (steering adds user turns after it), so saved context
 * checkpoints stay verifiable, and the run keeps all of its own history (prompt, proposals, results) for recovery.
 */
export function historyWindow(stored: readonly StoredMessage[], runId: RunId, limit: number): readonly StoredMessage[] {
  if (limit <= 0) return stored;
  const runStart = stored.findIndex(row => row.runId === runId);
  const anchor = runStart === -1 ? stored.length - 1 : runStart;
  let users = 0; let start = 0;
  for (let index = anchor; index >= 0; index -= 1) {
    if (stored[index]!.message.role === 'user' && ++users >= limit) { start = index; break; }
  }
  return stored.slice(start);
}

/** Find the same stable user-turn boundary without reading old message bodies. */
export async function historyStart(tx: SqlQueryable, conversationId: string, runId: RunId, limit: number): Promise<number> {
  if (limit <= 0) return 1;
  const result = await tx.query(`SELECT position FROM viper_engine.messages WHERE conversation_id = $1
    AND role = 'user' AND position <= coalesce(
      (SELECT min(position) FROM viper_engine.messages WHERE conversation_id = $1 AND run_id = $2),
      (SELECT max(position) FROM viper_engine.messages WHERE conversation_id = $1), 0)
    ORDER BY position DESC LIMIT 1 OFFSET $3`, [conversationId, runId, limit - 1]);
  return result.rows.length === 0 ? 1 : integer(asRow(result.rows[0]), 'position');
}

/** Saved runs retain their original window even if the host changes its configuration. */
export async function checkpointHistoryStart(tx: SqlQueryable, conversationId: string, runId: RunId,
  limit: number, state: import('../../../contracts/messages/json.js').JsonObject | undefined): Promise<number> {
  if (state === undefined) return historyStart(tx, conversationId, runId, limit);
  const first = state['historyWindowFirst'];
  if (first === undefined) return historyStart(tx, conversationId, runId, historyBubbleLimit());
  if (first === null) return 1;
  if (typeof first !== 'string') throw new Error('Invalid saved history window');
  const result = await tx.query('SELECT position FROM viper_engine.messages WHERE conversation_id = $1 AND id = $2', [conversationId, first]);
  if (result.rows.length === 0) throw new Error('Saved history window is unavailable');
  return integer(asRow(result.rows[0]), 'position');
}

function executionState(row: unknown) {
  if (row === undefined) return undefined;
  const saved = asRow(row);
  return { revision: integer(saved, 'revision'), state: parseJsonObject(saved['state']) };
}

export function checkpointExtras(
  saved: { readonly revision: number; readonly state: JsonObject } | undefined,
  inheritedTools: readonly string[] | undefined,
  priorContext?: PriorContext,
) {
  return {
    ...(saved === undefined ? {} : { execution: Object.freeze(saved) }),
    ...(inheritedTools === undefined ? {} : { inheritedTools }),
    ...(priorContext === undefined ? {} : { priorContext }),
  };
}

function activeAlias(item: unknown): string | undefined {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined;
  const alias = (item as Record<string, unknown>)['alias'];
  return typeof alias === 'string' && alias.length > 0 ? alias : undefined;
}

export function inheritedDiscoveryTools(row: unknown, decode: (raw: unknown) => JsonObject): readonly string[] | undefined {
  if (row === undefined) return undefined;
  const discovery = decode(asRow(row)['state'])['toolDiscovery'];
  if (discovery === null || typeof discovery !== 'object' || Array.isArray(discovery)) return undefined;
  const active = (discovery as Record<string, unknown>)['active'];
  if (!Array.isArray(active)) return undefined;
  const aliases = active.map(activeAlias).filter((alias): alias is string => alias !== undefined);
  return aliases.length > 0 ? Object.freeze(aliases) : undefined;
}

export function firstInheritedTools(rows: readonly unknown[], decode: (raw: unknown) => JsonObject): readonly string[] | undefined {
  for (const row of rows) {
    const aliases = inheritedDiscoveryTools(row, decode);
    if (aliases !== undefined) return aliases;
  }
  return undefined;
}

async function priorDiscoveryTools(tx: SqlQueryable, scope: TrustedScope, conversationId: string, runId: RunId, active: boolean) {
  if (!active) return undefined;
  const result = await tx.query(
    `SELECT rc.state FROM viper_engine.runs r
     JOIN viper_engine.runtime_checkpoints rc ON rc.run_id = r.id
     WHERE r.conversation_id = $1 AND r.id <> $2 AND r.actor_id = $3 AND r.app_id = $4 AND r.tenant_key = $5
     ORDER BY r.created_at DESC, r.id DESC LIMIT 10`,
    [conversationId, runId, ...ownerColumns(scope)],
  );
  return firstInheritedTools(result.rows, raw => parseJsonObject(raw));
}

/** A run that already saved its own state never inherits again. */
export function firstLoadOnly(saved: unknown, inherit: InheritContext | undefined): InheritContext | undefined {
  return saved === undefined ? inherit : undefined;
}

async function priorRow(tx: SqlQueryable, scope: TrustedScope, conversationId: string, runId: RunId): Promise<PriorRow | undefined> {
  const result = await tx.query(
    `SELECT rc.state, floor(extract(epoch FROM r.updated_at) * 1000)::text AS ended_at FROM viper_engine.runs r
     JOIN viper_engine.runtime_checkpoints rc ON rc.run_id = r.id
     WHERE r.conversation_id = $1 AND r.id <> $2 AND r.actor_id = $3 AND r.app_id = $4 AND r.tenant_key = $5
       AND r.status IN ('completed', 'partial', 'failed', 'cancelled')
     ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, priorParameters(scope, conversationId, runId));
  if (result.rows.length === 0) return undefined;
  const row = asRow(result.rows[0]);
  return { state: parseJsonObject(row['state']), endedAt: Number(row['ended_at']) };
}

/**
 * Resume snapshot in one REPEATABLE READ transaction: run state, full conversation history,
 * the run's tool-call ledger and approvals, and the event cursor all reflect the same instant.
 * A run is resumed from this, never from a client-supplied history.
 */
export class PostgresCheckpointReader implements CheckpointReader {
  constructor(private readonly pool: SqlPool, private readonly historyLimit?: number) {}

  async load(scope: TrustedScope, runId: RunId, options: { readonly maxMessages?: number; readonly inherit?: InheritContext } = {}): Promise<StateResult<RunCheckpoint>> {
    const max = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
    if (!Number.isSafeInteger(max) || max < 1 || max > 100000) throw new RangeError('Invalid message limit');
    return withSnapshot(this.pool, async tx => {
      const runRow = await tx.query(`SELECT ${RUN_COLUMNS} FROM viper_engine.runs WHERE id = $1`, [runId]);
      if (runRow.rows[0] === undefined) return stateConflict<RunCheckpoint>(NOT_FOUND);
      const run = runRecord(runRow.rows[0]);
      if (checkOwnership(run.owner, scope) !== undefined) return stateConflict<RunCheckpoint>(NOT_FOUND);
      const conversation = await tx.query('SELECT revision, next_message_position FROM viper_engine.conversations WHERE id = $1', [run.conversationId]);
      const counts = asRow(conversation.rows[0]);
      const bubbleLimit = this.historyLimit ?? historyBubbleLimit();
      const effectiveMax = bubbleLimit > 0 ? 100000 : max;
      if (integer(counts, 'next_message_position') > effectiveMax) throw new RangeError(`History exceeds ${max} messages; compact before resuming`);
      // One SQL connection: sequential queries retain the snapshot without pg's deprecated query queue.
      const execution = await tx.query('SELECT revision, state FROM viper_engine.runtime_checkpoints WHERE run_id = $1', [runId]);
      const saved = executionState(execution.rows[0]);
      const inheritedTools = await priorDiscoveryTools(tx, scope, run.conversationId, runId, saved?.state['toolDiscovery'] === undefined);
      const natural = await checkpointHistoryStart(tx, run.conversationId, runId, bubbleLimit, saved?.state);
      const { cutoff, prior } = await inheritedWindow(tx, run.conversationId, { natural, limit: bubbleLimit },
        firstLoadOnly(saved, options.inherit), () => priorRow(tx, scope, run.conversationId, runId));
      const messages = await tx.query(`SELECT ${MESSAGE_COLUMNS} FROM viper_engine.messages WHERE conversation_id = $1 AND position >= $2 ORDER BY position`, [run.conversationId, cutoff]);
      const calls = await tx.query(`SELECT ${TOOL_CALL_COLUMNS} FROM viper_engine.tool_calls WHERE run_id = $1 ORDER BY created_at, id LIMIT $2`, [runId, max + 1]);
      const approvals = await tx.query(`SELECT ${APPROVAL_COLUMNS} FROM viper_engine.approvals WHERE run_id = $1 ORDER BY created_at, id LIMIT $2`, [runId, max + 1]);
      if (calls.rows.length > max || approvals.rows.length > max) throw new RangeError('Checkpoint ledger exceeds bounded record limit');
      const stored = messages.rows.map(storedMessage);
      return stateOk(Object.freeze({
        run, usage: await runUsage(tx, runId), conversationRevision: integer(counts, 'revision'),
        history: Object.freeze(stored.map(row => row.message)),
        runMessageIds: Object.freeze(stored.filter(row => row.runId === runId).map(row => row.message.id)),
        toolCalls: Object.freeze(calls.rows.map(toolCallRecord)),
        approvals: Object.freeze(approvals.rows.map(approvalRecord)),
        lastEventSequence: integer(asRow(runRow.rows[0]), 'last_event_sequence'),
        ...checkpointExtras(saved, inheritedTools, prior),
      }));
    });
  }
}
