import { Buffer } from "node:buffer";
import { HranaError } from "../errors";
import type { CursorEntry } from "../hrana/protocol";

/** Maximum approximate size of results that are held in memory for one request. */
export const MAX_BUFFERED_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Approximate size of an encoded value or column without its content, such as `{"type":"text"}`. */
const VALUE_OVERHEAD_BYTES = 24;
/** Approximate size of an encoded statement result or error without its content. */
const ENTRY_OVERHEAD_BYTES = 80;

/** Counts the bytes that JSON adds to a string by escaping characters. */
function countEscapeBytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // `\"`, `\\` and `\n` take one additional byte, and other control characters such as `\u0001` five.
    if (c === 0x22 || c === 0x5c || (c >= 0x08 && c <= 0x0d && c !== 0x0b)) bytes += 1;
    else if (c < 0x20) bytes += 5;
  }
  return bytes;
}

function estimateTextBytes(text: string): number {
  const encoded = Buffer.byteLength(text);
  // RPC messages are limited to 32 MiB. They store a string with two bytes per character as soon as
  // it contains a single character outside of Latin-1.
  const transferred = encoded === text.length ? encoded : text.length * 2;
  return Math.max(encoded + countEscapeBytes(text), transferred);
}

function estimateValueBytes(value: SqlStorageValue): number {
  if (typeof value === "string") return VALUE_OVERHEAD_BYTES + estimateTextBytes(value);
  if (value instanceof ArrayBuffer) {
    return VALUE_OVERHEAD_BYTES + Math.ceil(value.byteLength / 3) * 4;
  }
  return VALUE_OVERHEAD_BYTES;
}

/**
 * Estimates the encoded size of a part of a result.
 *
 * Column names and error messages count as well. Both can contain long pieces of the SQL text, which a
 * client may store once and then execute many times.
 *
 * @param entry - Entry to measure.
 * @returns The approximate number of bytes in the JSON encoding.
 */
export function estimateEntryBytes(entry: CursorEntry): number {
  switch (entry.type) {
    case "row":
      return entry.row.reduce<number>((bytes, value) => bytes + estimateValueBytes(value), 0);
    case "step_begin":
      return entry.columns.reduce(
        (bytes, name) => bytes + estimateValueBytes(name),
        ENTRY_OVERHEAD_BYTES,
      );
    case "step_error":
    case "error":
      return ENTRY_OVERHEAD_BYTES + estimateTextBytes(entry.error.message);
    case "step_end":
      // Included in the overhead of `step_begin`.
      return 0;
  }
}

/** Limits the memory that buffered results take up. */
export class ByteBudget {
  #remaining: number;

  /**
   * Starts with the whole limit available.
   *
   * @param limit - Limit in bytes. Defaults to {@link MAX_BUFFERED_RESPONSE_BYTES}.
   */
  constructor(private readonly limit: number = MAX_BUFFERED_RESPONSE_BYTES) {
    this.#remaining = limit;
  }

  /**
   * Accounts for an entry that is added to the response.
   *
   * @param entry - Entry to account for, measured with {@link estimateEntryBytes}.
   * @throws {@link HranaError} `RESPONSE_TOO_LARGE` if the entry does not fit.
   */
  consume(entry: CursorEntry): void {
    this.#remaining -= estimateEntryBytes(entry);
    if (this.#remaining < 0) {
      throw new HranaError(
        "RESPONSE_TOO_LARGE",
        `The result exceeds the limit of ${this.limit} bytes for buffered responses; use a cursor`,
      );
    }
  }

  /**
   * Remembers the current state.
   *
   * @returns A function that gives back everything consumed since, for use when a result is dropped.
   */
  checkpoint(): () => void {
    const remaining = this.#remaining;
    return () => {
      this.#remaining = remaining;
    };
  }
}
