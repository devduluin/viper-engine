import type { RunId } from '../../../contracts/identity/ids.js';
import type { TrustedScope } from '../../../contracts/identity/scope.js';
import type { JsonObject } from '../../../contracts/messages/json.js';
import type { StateConflict } from '../../../contracts/state/result.js';
import type { TaskTokenCommit, TaskTokenUsage } from '../../../contracts/state/task-tokens.js';
import type { SqlQueryable } from './sql-client.js';
import { asRow, ownerColumns } from './rows.js';

type Dialect = 'postgres' | 'sqlite';
const exhausted = { code: 'task_budget_exhausted', message: 'Task token budget reached' } as const;

const count = (value: unknown): number => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
};

function field(key: string, dialect: Dialect): string {
  return dialect === 'sqlite' ? `json_extract(s.state, '$.${key}')` : `s.state #>> '{${key.replaceAll('.', ',')}}'`;
}

/** Separate from run-row locks: child settlement may itself need a lock on the parent run. */
export async function lockTaskTokens(tx: SqlQueryable, scope: TrustedScope, runId: RunId): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended(coalesce(root_run_id,id)::text, 71802))
    FROM viper_engine.runs WHERE id = $1 AND actor_id = $2 AND app_id = $3 AND tenant_key = $4`,
  [runId, ...ownerColumns(scope)]);
}

async function snapshot(db: SqlQueryable, scope: TrustedScope, runId: RunId, dialect: Dialect) {
  const p = (index: number) => dialect === 'postgres' ? `$${index}` : '?';
  const { rows } = await db.query(`WITH origin AS (
      SELECT coalesce(root_run_id,id) AS root, actor_id, app_id, tenant_key FROM viper_engine.runs
      WHERE id = ${p(1)} AND actor_id = ${p(2)} AND app_id = ${p(3)} AND tenant_key = ${p(4)}
    )
    SELECT origin.root, r.id, r.status, ${field('limits.maxTotalTokens', dialect)} AS maximum,
      ${field('budget.chargedTokens', dialect)} AS charged, ${field('taskClosing', dialect)} AS closing
    FROM origin JOIN viper_engine.runs r ON (r.id = origin.root OR r.root_run_id = origin.root)
      AND r.actor_id = origin.actor_id AND r.app_id = origin.app_id AND r.tenant_key = origin.tenant_key
    LEFT JOIN viper_engine.runtime_checkpoints s ON s.run_id = r.id`, [runId, ...ownerColumns(scope)]);
  const members = rows.map(asRow);
  const root = members.find(row => row['id'] === row['root']);
  const maximum = count(root?.['maximum']);
  if (root === undefined || maximum === 0 || maximum === Number.MAX_SAFE_INTEGER) return undefined;
  const closing = root['closing'] === 'true' || root['closing'] === 1;
  const closed = ['completed', 'partial', 'failed', 'cancelled'].includes(String(root['status']));
  const used = members.reduce((total, row) => total + count(row['charged']), 0);
  const own = count(members.find(row => row['id'] === runId)?.['charged']);
  // Reserve context as well as output for up to one tools-free closing call by the root.
  const reserve = Math.min(256_000, Math.floor(maximum / 5));
  return { root: root['id'] === runId, closing, closed, used, own, maximum, workLimit: maximum - reserve };
}

export async function taskTokenUsage(db: SqlQueryable, scope: TrustedScope, runId: RunId, dialect: Dialect): Promise<TaskTokenUsage | undefined> {
  const task = await snapshot(db, scope, runId, dialect);
  if (task === undefined) return undefined;
  return { root: task.root, closing: task.closing || task.closed,
    remaining: Math.max(0, task.maximum - task.used),
    workRemaining: task.closing || task.closed ? 0 : Math.max(0, task.workLimit - task.used) };
}

function admissionLimit(task: NonNullable<Awaited<ReturnType<typeof snapshot>>>, mode: 'work' | 'closing'): number {
  if (task.closed || task.closing) return 0;
  if (mode === 'work') return task.workLimit;
  return task.root ? task.maximum : 0;
}

/** Called in the same fenced transaction that stores the new reservation in the run checkpoint. */
export async function taskTokenConflict(db: SqlQueryable, scope: TrustedScope, runId: RunId, state: JsonObject,
  mode: TaskTokenCommit | undefined, dialect: Dialect): Promise<StateConflict | undefined> {
  if (mode === undefined || mode === 'settle') return undefined;
  const task = await snapshot(db, scope, runId, dialect);
  if (task === undefined) return undefined;
  const budget = state['budget'] as JsonObject | undefined;
  const next = count(budget?.['chargedTokens']);
  const limit = admissionLimit(task, mode);
  return next <= task.own || task.used - task.own + next > limit ? exhausted : undefined;
}
