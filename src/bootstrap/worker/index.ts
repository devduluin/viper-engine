import { randomUUID } from 'node:crypto';
import { parseId } from '../../contracts/identity/ids.js';
import { PostgresRunStore } from '../../adapters/persistence/postgres/run-store.js';
import { createViperEngine } from '../engine.js';
import type { ViperEngineOptions } from '../engine-types.js';
import { persistedRunInstructions } from '../http.js';
import { PostgresWorkerControl } from '../../adapters/persistence/postgres/worker-control.js';
import type { SqlPool } from '../../adapters/persistence/postgres/sql-client.js';
import type { WorkerRetryPolicy } from '../../contracts/worker/control.js';
import type { WorkerOptions, WorkerEvent } from '../../application/worker/types.js';
import { createWorkerHost } from '../../application/worker/host.js';
import { workerFailureCode } from './failures.js';
import { workerInstructions } from './instructions.js';
import { deadLetter, parseMaxDeliveryFailures } from './dead-letter.js';
import { guardWorkerSchema } from './schema-guard.js';
import { assertSchemaReady } from '../database.js';
import { SqliteRunStore } from '../../adapters/persistence/sqlite/run-store.js';
import { SqliteWorkerControl } from '../../adapters/persistence/sqlite/worker-control.js';
import { isSqlitePool } from '../database-dialect.js';
import { cancelHubFor } from '../../shared/async/cancel-hub.js';
export type { WorkerEvent, WorkerHandle, WorkerStatus } from '../../application/worker/types.js';

export interface EngineWorkerOptions extends Omit<WorkerOptions, 'workerId'> {
  readonly workerId?: string; readonly retry?: Partial<WorkerRetryPolicy>;
  /** Consecutive failed deliveries before the run ends as `failed` (default 20). */
  readonly maxDeliveryFailures?: number;
  /** Check on start that the database is migrated for this build (default true); fails fast with SchemaNotReadyError. */
  readonly schemaCheck?: boolean;
  readonly onEvent?: (event: WorkerEvent) => void | Promise<void>;
}

/** Shared API/engine DB; host owns migrations/pool. Factory owns this engine's MCP sessions. */
export function createEngineWorker(pool: SqlPool, engineOptions: Omit<ViperEngineOptions, 'onDeliveryFailure'>, options: EngineWorkerOptions = {}) {
  options = Object.freeze({ ...options }); engineOptions = Object.freeze({ ...engineOptions });
  const clock = engineOptions.clock ?? { now: () => Date.now() };
  const maxFailures = parseMaxDeliveryFailures(options.maxDeliveryFailures);
  const ids = engineOptions.ids ?? { next: <K extends string>(kind: K) => parseId(kind, `${kind}-${randomUUID()}`) };
  const sqlite = isSqlitePool(pool);
  const now = () => clock.now();
  const runs = sqlite ? new SqliteRunStore(pool, now) : new PostgresRunStore(pool);
  const retry = { baseMs: 1000, maxMs: 300000, authenticationMs: 30000, ...options.retry };
  const control = sqlite ? new SqliteWorkerControl(pool, retry, now) : new PostgresWorkerControl(pool, retry);
  const saved = persistedRunInstructions(pool); const configured = engineOptions.instructions;
  const engine = createViperEngine(pool, { ...engineOptions, clock,
    instructions: workerInstructions(configured, saved),
    onDeliveryFailure: async (claim, error) => {
      const deferred = await control.defer(claim, workerFailureCode(error));
      // Without this line a step that keeps throwing leaves no trace of why.
      console.warn(JSON.stringify({ event: 'viper_delivery_failed', runId: claim.runId,
        failures: deferred.ok ? deferred.value.failures : null,
        error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : typeof error }));
      if (deferred.ok && deferred.value.failures >= maxFailures) await deadLetter(runs, claim, clock, ids);
    },
  });
  const host = createWorkerHost({ engine, clock, maintain: limit => control.maintain(limit), classify: workerFailureCode,
    subscribeWake: onWake => cancelHubFor(pool).subscribeWake(onWake),
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }) },
  { ...options, workerId: options.workerId ?? `worker-${randomUUID()}` });
  return options.schemaCheck === false ? host : guardWorkerSchema(host, () => assertSchemaReady(pool));
}
