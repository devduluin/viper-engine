import type { Message } from '../../contracts/messages/message.js';
import { isParsedMessage } from '../../contracts/messages/parse-message.js';

interface Entry<T> { readonly key: string; readonly prefix: readonly Message[]; readonly value: T }
const ENTRIES_PER_PREFIX = 4;

/**
 * Remembers a result derived from an exact sequence of immutable messages. Entries hang off the last message of the
 * sequence, so they are collected with it. A hit needs the same key and the very same message objects in the same order;
 * messages that the parser did not produce may still change and are never remembered.
 */
export class PrefixMemo<T> {
  private readonly byLast = new WeakMap<Message, readonly Entry<T>[]>();

  get(prefix: readonly Message[], key: string, compute: () => T): T {
    const last = prefix.at(-1);
    if (last === undefined) return compute();
    const entries = this.byLast.get(last) ?? [];
    const hit = entries.find(entry => entry.key === key && entry.prefix.length === prefix.length
      && entry.prefix.every((message, index) => message === prefix[index]));
    if (hit !== undefined) return hit.value;
    const value = compute();
    if (prefix.every(isParsedMessage)) this.byLast.set(last, [{ key, prefix: [...prefix], value }, ...entries].slice(0, ENTRIES_PER_PREFIX));
    return value;
  }
}
