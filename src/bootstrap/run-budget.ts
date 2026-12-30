import type { ViperEngineOptions } from './engine-types.js';
import type { SqlPool } from '../adapters/persistence/postgres/sql-client.js';
import type { RunLimits } from '../agent/policies/limits.js';
import type { ModeBudget } from '../contracts/models/budget-profiles.js';
import type { TrustedScope } from '../contracts/identity/scope.js';
import { AUTO_RUN_TOKEN_CEILING, RUN_TOKEN_BUDGETS, validateBudgetProfiles } from '../contracts/models/budget-profiles.js';
import { runEffortFromDatabase } from './model.js';
import { isSqlitePool } from './database-dialect.js';

/** Resolve once for a new run; durable execution preserves the selected limits thereafter. */
export function runBudgetSelector(pool: SqlPool, options: ViperEngineOptions, limits: RunLimits) {
  const profiles = options.budgetProfiles === undefined ? undefined : validateBudgetProfiles(options.budgetProfiles);
  const mode = options.defaultBudgetMode ?? 'medium';
  if (!['low', 'medium', 'high'].includes(mode)) throw new RangeError('Invalid default budget mode');
  const effort = runEffortFromDatabase(pool);
  const caps = Object.freeze({ ...options.limits });
  const parameter = isSqlitePool(pool) ? '?' : '$1';
  return async (id: string, scope: TrustedScope) => {
    if (profiles === undefined) return {};
    const limit = await options.runTokenLimit?.(scope);
    const profile = withUserLimit(profiles[await effort(id) ?? mode], profiles.high, limit, profiles.hardMaxTotalTokens);
    const { rows } = await pool.query(
      `SELECT payload ->> 'tokenBudget' AS token_budget FROM viper_engine.run_events WHERE run_id = ${parameter} AND sequence = 1 AND type = 'run.queued'`, [id]);
    const tokenBudget = (rows[0] as { token_budget?: unknown } | undefined)?.token_budget;
    const selected = RUN_TOKEN_BUDGETS.find(value => String(value) === String(tokenBudget));
    const requested = limit !== undefined ? profile.maxTotalTokens : selected === 'auto' ? AUTO_RUN_TOKEN_CEILING : selected ?? Math.min(profile.maxTotalTokens, AUTO_RUN_TOKEN_CEILING);
    const maxTotalTokens = cap(cap(requested, profiles.hardMaxTotalTokens), caps.maxTotalTokens);
    return { maxModelCalls: cap(profile.maxModelCalls, options.maxModelCalls),
      maxOutputTokens: cap(profile.maxOutputTokens, options.maxOutputTokens),
      limits: { ...limits, maxTotalTokens,
        ...(profile.maxSteps === undefined ? {} : { maxSteps: cap(profile.maxSteps, caps.maxSteps), reserveFinalStep: true }),
        maxToolCalls: cap(profile.maxToolCalls, caps.maxToolCalls), maxDurationMs: cap(profile.maxDurationMs, caps.maxDurationMs) } };
  };
}
/** A user who raises the limit also gets the rounds and time to use it, never more than the deepest mode's. */
function withUserLimit(profile: ModeBudget, deepest: ModeBudget, limit: number | undefined, hardMaximum: number): ModeBudget {
  if (limit === undefined) return profile;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid user token limit');
  const maxTotalTokens = Math.min(limit, hardMaximum);
  if (maxTotalTokens <= profile.maxTotalTokens) return { ...profile, maxTotalTokens };
  return { ...profile, maxTotalTokens, maxModelCalls: Math.max(profile.maxModelCalls, deepest.maxModelCalls),
    maxToolCalls: Math.max(profile.maxToolCalls, deepest.maxToolCalls), maxDurationMs: Math.max(profile.maxDurationMs, deepest.maxDurationMs) };
}
function cap(value: number, maximum: number | undefined) { return Math.min(value, maximum ?? value); }
