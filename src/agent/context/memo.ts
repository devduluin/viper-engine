import type { Message } from '../../contracts/messages/message.js';

/**
 * A step evaluates many candidate requests over the same immutable messages. These helpers compute a pure function of a
 * frozen input once instead of once per candidate; results are values, never identity-dependent, and anything that is
 * not frozen is recomputed every time so a mutable input can never be served stale.
 */
const encoder = new TextEncoder();
const sizes = new WeakMap<object, number>();

/** UTF-8 bytes of the JSON serialization; cached for frozen objects. */
export function jsonBytes(value: unknown): number {
  const cacheable = typeof value === 'object' && value !== null && Object.isFrozen(value);
  const hit = cacheable ? sizes.get(value) : undefined;
  if (hit !== undefined) return hit;
  const bytes = encoder.encode(JSON.stringify(value)).byteLength;
  if (cacheable) sizes.set(value, bytes);
  return bytes;
}

/** Memoizes `compute` per message object, only for messages whose content cannot change. */
export function memoizedByMessage<M extends Message, R>(compute: (message: M) => R): (message: M) => R {
  const cache = new WeakMap<Message, R>();
  return message => {
    const hit = cache.get(message);
    if (hit !== undefined) return hit;
    const value = compute(message);
    if (Object.isFrozen(message) && Object.isFrozen(message.content)) cache.set(message, value);
    return value;
  };
}
