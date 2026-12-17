import { assertTimerDuration } from './delay.js';
import { DeadlineExceededError } from './errors.js';

export interface IdleDeadlineOptions {
  /** Maximum silence allowed. Every `touch()` restarts this window. */
  readonly timeoutMs: number;
  readonly operationName: string;
  /** Absolute cap: no amount of `touch()` moves past it. */
  readonly hardDeadlineAt?: number;
  readonly signal?: AbortSignal;
  /** Injected for deterministic tests; defaults to Date.now. */
  readonly now?: () => number;
}

/**
 * Bounds an operation by *silence* rather than by total duration.
 *
 * A long tool that keeps proving it is alive (progress notifications, streamed chunks) is allowed
 * to outlive `timeoutMs`, because the only thing that window is meant to detect is a peer that went
 * quiet. A call that says nothing for `timeoutMs` is still cut.
 *
 * `hardDeadlineAt` is the absolute ceiling and is never extended: liveness can only spend time that
 * the caller already granted. Without it, a chatty peer could hold the slot forever.
 *
 * On timeout the operation's signal is aborted with a DeadlineExceededError and the returned
 * promise rejects with it. Aborting is a request only: work that ignores the signal keeps running,
 * and a remote side effect may already have happened.
 */
export function withIdleDeadline<T>(
  operation: (signal: AbortSignal, touch: () => void) => Promise<T>,
  options: IdleDeadlineOptions,
): Promise<T> {
  assertTimerDuration('timeoutMs', options.timeoutMs);
  const now = options.now ?? (() => Date.now());
  const caller = options.signal;
  if (caller?.aborted) return Promise.reject(caller.reason);
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const cleanup = (): void => {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      caller?.removeEventListener('abort', onCallerAbort);
    };
    const stop = (reason: unknown): void => {
      if (settled) return;
      cleanup();
      controller.abort(reason);
      reject(reason);
    };
    const remainingHard = (): number => {
      if (options.hardDeadlineAt === undefined) return Infinity;
      return options.hardDeadlineAt - now();
    };
    const arm = (): void => {
      if (settled) return;
      if (timer !== undefined) clearTimeout(timer);
      const delayMs = Math.max(0, Math.min(options.timeoutMs, remainingHard()));
      timer = setTimeout(() => {
        stop(new DeadlineExceededError(options.operationName, options.timeoutMs));
      }, delayMs);
    };
    function onCallerAbort(): void {
      stop(caller?.reason);
    }

    caller?.addEventListener('abort', onCallerAbort, { once: true });
    arm();

    // Every touch restarts the silence window, but never past the hard deadline.
    const touch = (): void => {
      if (settled) return;
      if (remainingHard() <= 0) {
        stop(new DeadlineExceededError(options.operationName, options.timeoutMs));
        return;
      }
      arm();
    };

    startOperation(operation, controller.signal, touch).then(
      value => { if (settled) return; cleanup(); resolve(value); },
      (error: unknown) => { if (settled) return; cleanup(); reject(error); },
    );
  });
}

function startOperation<T>(
  operation: (signal: AbortSignal, touch: () => void) => Promise<T>,
  signal: AbortSignal,
  touch: () => void,
): Promise<T> {
  try {
    return Promise.resolve(operation(signal, touch));
  } catch (error) {
    return Promise.reject(error);
  }
}
