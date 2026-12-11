import type { AgentDialect } from '../postgres/agent-store.js';
import { lockRun } from './run-store.js';

/** The pool binds $1-style parameters by name, so shared queries can reuse one; timestamps are *_ms integers. */
export function sqliteAgents(clock: () => number): AgentDialect {
  return { param: n => `$${n}`, time: n => `$${n}`, column: name => `${name}_ms`,
    lockParent: (db, scope, id) => lockRun(db, scope, id, clock) };
}

export const SQLITE_AGENTS = sqliteAgents(Date.now);
