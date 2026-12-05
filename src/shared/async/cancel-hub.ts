/** Process-local rendezvous keyed by root DB pool so cancellations wake workers without polling delay. */
export interface CancelHub {
  subscribeRun(runId: string, onCancel: () => void): () => void;
  subscribeWake(onWake: () => void): () => void;
  emitCancel(runId: string): void;
  emitWake(): void;
}

const hubs = new WeakMap<object, CancelHub>();

export function cancelHubFor(pool: object): CancelHub {
  const existing = hubs.get(pool);
  if (existing !== undefined) return existing;
  const runListeners = new Map<string, Set<() => void>>();
  const wakeListeners = new Set<() => void>();
  const hub: CancelHub = Object.freeze({
    subscribeRun(runId: string, onCancel: () => void) {
      let listeners = runListeners.get(runId);
      if (listeners === undefined) {
        listeners = new Set();
        runListeners.set(runId, listeners);
      }
      listeners.add(onCancel);
      return () => {
        listeners.delete(onCancel);
        if (listeners.size === 0) runListeners.delete(runId);
      };
    },
    subscribeWake(onWake: () => void) {
      wakeListeners.add(onWake);
      return () => { wakeListeners.delete(onWake); };
    },
    emitWake() {
      for (const listener of [...wakeListeners]) listener();
    },
    emitCancel(runId: string) {
      const listeners = runListeners.get(runId);
      if (listeners !== undefined) {
        for (const listener of [...listeners]) listener();
      }
      hub.emitWake();
    },
  });
  hubs.set(pool, hub);
  return hub;
}
