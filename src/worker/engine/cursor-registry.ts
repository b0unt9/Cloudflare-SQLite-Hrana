import { HranaError } from "../errors";
import type { CursorEntry } from "../hrana/protocol";

/** Time after which a cursor that nobody reads is closed. */
export const CURSOR_IDLE_TIMEOUT_MS = 30_000;

interface OpenCursor {
  readonly entries: Generator<CursorEntry, void>;
  lastUsedAt: number;
}

/**
 * Keeps track of cursors that are read across several events.
 *
 * An open cursor locks its tables against schema changes, so abandoned cursors have to be closed.
 * This happens when the next request arrives. A timer would keep the Durable Object in memory.
 */
export class CursorRegistry {
  readonly #cursors = new Map<string, OpenCursor>();

  /**
   * Registers a cursor.
   *
   * @param key - Unique key, whose prefix groups the cursors of a token or connection.
   * @param entries - Running batch. Closing the cursor returns this generator early.
   * @throws {@link HranaError} `PROTOCOL_ERROR` if the key is in use.
   */
  open(key: string, entries: Generator<CursorEntry, void>): void {
    if (this.#cursors.has(key)) {
      throw new HranaError("PROTOCOL_ERROR", "The cursor ID is in use");
    }
    this.#cursors.set(key, { entries, lastUsedAt: Date.now() });
  }

  /**
   * Returns the entries of a cursor and postpones its expiry.
   *
   * @param key - Key passed to {@link open}.
   * @returns The generator of the remaining entries.
   * @throws {@link HranaError} `CURSOR_NOT_FOUND` if the cursor does not exist or has expired.
   */
  use(key: string): Generator<CursorEntry, void> {
    const cursor = this.#cursors.get(key);
    if (cursor === undefined) {
      throw new HranaError(
        "CURSOR_NOT_FOUND",
        "The cursor does not exist or was closed after being idle",
      );
    }
    cursor.lastUsedAt = Date.now();
    return cursor.entries;
  }

  /**
   * Closes a cursor, if it exists.
   *
   * @param key - Key passed to {@link open}.
   */
  close(key: string): void {
    this.#cursors.get(key)?.entries.return();
    this.#cursors.delete(key);
  }

  /**
   * Closes all cursors whose key starts with the prefix. The empty prefix matches every cursor.
   *
   * @param prefix - Start of the keys to close.
   */
  closeAll(prefix: string): void {
    for (const key of this.#cursors.keys()) {
      if (key.startsWith(prefix)) this.close(key);
    }
  }

  /** Closes all cursors that have been idle for too long. */
  sweep(): void {
    const oldest = Date.now() - CURSOR_IDLE_TIMEOUT_MS;
    for (const [key, { lastUsedAt }] of this.#cursors) {
      if (lastUsedAt < oldest) this.close(key);
    }
  }
}
