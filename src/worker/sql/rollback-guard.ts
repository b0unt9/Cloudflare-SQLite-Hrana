import { HranaError } from "../errors";
import type { SqlStatement } from "./statement";

/**
 * Rejects statements that ask SQLite to roll back the enclosing transaction on a conflict.
 *
 * `workerd` runs every statement inside an implicit transaction of its own. When SQLite rolls that
 * transaction back by itself, `workerd` resets the whole Durable Object and disconnects all of its
 * clients. Three constructs can cause this:
 *
 * - `INSERT OR ROLLBACK` and `UPDATE OR ROLLBACK`;
 * - `RAISE(ROLLBACK, ...)` in a trigger;
 * - `ON CONFLICT ROLLBACK` in a table constraint, which takes effect on later, ordinary writes.
 *
 * @param statement - Statement to check before execution.
 * @throws {@link HranaError} `ROLLBACK_CONFLICT_NOT_SUPPORTED` if a construct is present.
 */
export function assertNoRollbackConflict({ tokens }: SqlStatement): void {
  for (let i = 2; i < tokens.length; i++) {
    if (tokens[i]?.keyword !== "ROLLBACK") continue;
    const previous = tokens[i - 1];
    const beforePrevious = tokens[i - 2]?.keyword;
    const isConflictClause =
      (previous?.keyword === "OR" &&
        (beforePrevious === "INSERT" || beforePrevious === "UPDATE")) ||
      (previous?.keyword === "CONFLICT" && beforePrevious === "ON") ||
      (previous?.text === "(" && beforePrevious === "RAISE");
    if (isConflictClause) {
      throw new HranaError(
        "ROLLBACK_CONFLICT_NOT_SUPPORTED",
        "The ROLLBACK conflict resolution is not supported; use ABORT, FAIL, IGNORE or REPLACE",
      );
    }
  }
}
