import { HranaError } from "../errors";

/**
 * Matches `workerd` messages such as
 * `UNIQUE constraint failed: t.a: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)`.
 */
const SQLITE_MESSAGE =
  /^(?<message>.*?)(?: at offset \d+)?: (?<code>SQLITE_[A-Z]+)(?: \(extended: (?<extended>SQLITE_[A-Z_]+)\))?$/s;

/**
 * Converts an error thrown by `sql.exec()` or its cursor.
 *
 * `workerd` reports the SQLite result code only as part of the message. The offset it reports is
 * dropped, because it refers to the SQL text after parameters have been rewritten.
 *
 * @param error - Value that was thrown.
 * @returns An error whose code is the extended SQLite result code, if there is one.
 */
export function fromSqliteError(error: unknown): HranaError {
  if (error instanceof HranaError) return error;
  const text = error instanceof Error ? error.message : String(error);
  const { message, code, extended } = SQLITE_MESSAGE.exec(text)?.groups ?? {};
  return new HranaError(
    (extended ?? code ?? "SQLITE_ERROR") as `SQLITE_${string}`,
    message ?? text,
  );
}
