import type { Clock } from '../../../contracts/identity/ports.js';
import type { McpCallOptions } from '../../../contracts/mcp/gateway.js';
import { assertTimerDuration } from '../../../shared/async/delay.js';
import { withIdleDeadline } from '../../../shared/async/idle-deadline.js';
import type { McpFailureCode } from '../../../contracts/mcp/outcome.js';

export function timingFailure(options: McpCallOptions, now: number): McpFailureCode | undefined {
  if (options.signal?.aborted === true) return 'cancelled';
  if (!Number.isFinite(now)) return 'invalid_value';
  if (options.deadlineAt === undefined) return undefined;
  if (!Number.isFinite(options.deadlineAt)) return 'invalid_value';
  return options.deadlineAt <= now ? 'timeout' : undefined;
}

/**
 * Whole-operation limit, including catalog pagination and advertised-resource checks.
 *
 * The window is measured between signs of life, not from the first byte: a tool call that keeps
 * sending progress notifications is allowed to run past `timeoutMs`, because the silence window
 * exists to catch a peer that went quiet, not to cap honest long work. `deadlineAt`, when the host
 * supplies one, stays an absolute ceiling that liveness can never extend.
 */
export function timedMcp<Value>(clock: Clock, timeoutMs: number, options: McpCallOptions,
  work: (bounded: McpCallOptions, touch: () => void) => Promise<Value>): Promise<Value> {
  assertTimerDuration('MCP request timeout', timeoutMs);
  const now = clock.now();
  if (!Number.isFinite(now)) throw new Error('Invalid MCP clock');
  const remaining = options.deadlineAt === undefined ? timeoutMs : options.deadlineAt - now;
  if (!Number.isFinite(remaining)) throw new Error('Invalid MCP deadline');
  return withIdleDeadline((signal, touch) => work({ ...options, signal }, touch), {
    operationName: 'MCP operation', timeoutMs: Math.max(0, Math.min(timeoutMs, remaining)),
    ...(options.deadlineAt === undefined ? {} : { hardDeadlineAt: options.deadlineAt }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    now: () => clock.now(),
  });
}
