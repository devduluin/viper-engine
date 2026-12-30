import type { ViperEngineOptions } from './engine-types.js';
import type { SqlPool } from '../adapters/persistence/postgres/sql-client.js';
import type { RunLimits } from '../agent/policies/limits.js';
import { validateBudgetProfiles } from '../contracts/models/budget-profiles.js';
import type { ModeBudget } from '../contracts/models/budget-profiles.js';
import type { TrustedScope } from '../contracts/identity/scope.js';
import { runEffortFromDatabase } from './model.js';

/** Resolve once for a new run; durable execution preserves the selected limits thereafter. */
export function runBudgetSelector(pool: SqlPool, options: ViperEngineOptions, limits: RunLimits) {
  const profiles = options.budgetProfiles === undefined ? undefined : validateBudgetProfiles(options.budgetProfiles);
  const mode = options.defaultBudgetMode ?? 'medium';
  if (!['low', 'medium', 'high'].includes(mode)) throw new RangeError('Invalid default budget mode');
  const effort = runEffortFromDatabase(pool);
  const caps = Object.freeze({ ...options.limits });
  return async (id: string, scope: TrustedScope) => {
    if (profiles === undefined) return {};
    const selected = profiles[await effort(id) ?? mode];
    const profile = withUserLimit(selected, profiles.high, await options.runTokenLimit?.(scope), profiles.hardMaxTotalTokens);
    return { maxModelCalls: cap(profile.maxModelCalls, options.maxModelCalls),
      maxOutputTokens: cap(profile.maxOutputTokens, options.maxOutputTokens),
      limits: { ...limits, maxTotalTokens: cap(profile.maxTotalTokens, caps.maxTotalTokens),
        maxToolCalls: cap(profile.maxToolCalls, caps.maxToolCalls), maxDurationMs: cap(profile.maxDurationMs, caps.maxDurationMs) } };
  };
}
/** A user who raises the limit also gets the rounds and time to use it, never more than the deepest mode's. */
function withUserLimit(profile: ModeBudget, deepest: ModeBudget, limit: number | undefined, hardMaximum: number): ModeBudget {
  if (limit === undefined) return profile;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid user token limit');
  const maxTotalTokens = Math.min(limit, hardMaximum);
  if (maxTotalTokens <= profile.maxTotalTokens) return { ...profile, maxTotalTokens };
  return { maxTotalTokens, maxOutputTokens: profile.maxOutputTokens, maxModelCalls: Math.max(profile.maxModelCalls, deepest.maxModelCalls),
    maxToolCalls: Math.max(profile.maxToolCalls, deepest.maxToolCalls), maxDurationMs: Math.max(profile.maxDurationMs, deepest.maxDurationMs) };
}
function cap(value: number, maximum: number | undefined) { return Math.min(value, maximum ?? value); }
