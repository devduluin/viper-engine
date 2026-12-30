import type { StoredMessage } from '../../../contracts/state/checkpoints.js';

/** Characters of serialized content kept per database; the oldest-used messages leave first. */
export const MESSAGE_CACHE_CHARS = 24_000_000;
interface Entry { readonly stored: StoredMessage; readonly chars: number }

/**
 * Decoded messages by id. The schema refuses updates to a stored message, so a committed one never changes and needs
 * validating once, not on every checkpoint read. Handing out the same frozen object also keeps the identity-keyed
 * measurements of the context pipeline valid across steps. Only committed rows may be added: see SqliteRunJournal.
 */
export class MessageCache {
  private readonly entries = new Map<string, Entry>();
  private chars = 0;
  constructor(private readonly limit = MESSAGE_CACHE_CHARS) {}

  get(id: string): StoredMessage | undefined {
    const entry = this.entries.get(id);
    if (entry === undefined) return undefined;
    this.entries.delete(id); this.entries.set(id, entry);
    return entry.stored;
  }

  add(stored: StoredMessage, chars: number): void {
    const id = stored.message.id;
    if (this.entries.has(id) || chars > this.limit) return;
    this.entries.set(id, { stored, chars }); this.chars += chars;
    for (const [oldest, entry] of this.entries) {
      if (this.chars <= this.limit) break;
      this.entries.delete(oldest); this.chars -= entry.chars;
    }
  }

  get size(): number { return this.entries.size; }
}

const caches = new WeakMap<object, MessageCache>();

/** One cache per root pool, shared by its journal and checkpoint readers. */
export function messageCacheFor(pool: object): MessageCache {
  let cache = caches.get(pool);
  if (cache === undefined) { cache = new MessageCache(); caches.set(pool, cache); }
  return cache;
}
