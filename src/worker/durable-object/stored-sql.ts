import { Buffer } from "node:buffer";
import { HranaError } from "../errors";

/**
 * Maximum total size of the SQL texts of one WebSocket connection, and of all HTTP streams together.
 *
 * Even read-only clients may store SQL. Without a limit, they could fill up the storage of the
 * database, or its memory in the case of HTTP.
 */
export const MAX_TOTAL_STORED_SQL_BYTES = 16 * 1024 * 1024;

/** Approximate memory that a stored text takes up in addition to its content. */
const TEXT_OVERHEAD_BYTES = 100;

/**
 * Returns the size of an SQL text for the purpose of {@link MAX_TOTAL_STORED_SQL_BYTES}.
 *
 * @param sql - SQL text to measure.
 * @returns The UTF-8 size in bytes plus a fixed overhead per text.
 */
export function measureStoredSql(sql: string): number {
  return Buffer.byteLength(sql) + TEXT_OVERHEAD_BYTES;
}

/**
 * Checks the total size of stored SQL texts before another one is added.
 *
 * @param totalBytes - Total size including the new text.
 * @throws {@link HranaError} `STORED_SQL_TOO_LARGE` if it exceeds the limit.
 */
export function assertStoredSqlFits(totalBytes: number): void {
  if (totalBytes > MAX_TOTAL_STORED_SQL_BYTES) {
    throw new HranaError(
      "STORED_SQL_TOO_LARGE",
      `All stored SQL texts together are limited to ${MAX_TOTAL_STORED_SQL_BYTES} bytes`,
    );
  }
}
