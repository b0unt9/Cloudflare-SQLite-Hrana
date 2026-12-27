import { HranaError } from "../errors";
import type { SqlSource, Stmt } from "../hrana/protocol";
import type { HranaNamedArg, HranaValue } from "../hrana/value";
import { type BoundStatement, bindParameters } from "../sql/binder";
import { assertReadOnly, isReadOnlyStatement } from "../sql/read-only";
import { assertNoRollbackConflict } from "../sql/rollback-guard";
import { type SqlStatement, splitStatements } from "../sql/statement";
import { parseTransactionCommand, type TransactionCommand } from "../sql/transaction";
import { isDataModification } from "../sql/with-clause";

/** Client-specific settings that apply to every statement of a request. */
export interface ExecutionContext {
  /** Whether the client may write. */
  readonly rw: boolean;
  /** Whether the client's encoding can represent infinite numbers. */
  readonly supportsInfinity: boolean;
  /** Looks up SQL text that the client stored earlier. */
  readonly getStoredSql: (sqlId: number) => string | undefined;
}

/** A statement that has passed all checks and is ready to run. */
export type PreparedStatement =
  /** Transaction control, which has to be emulated. */
  | { readonly kind: "transaction"; readonly command: TransactionCommand }
  | {
      /**
       * - `query`: known not to write, so its rows can be read lazily.
       * - `utility`: a `PRAGMA` or `EXPLAIN`. Settings only take effect outside of a transaction.
       * - `write`: anything else.
       */
      readonly kind: "query" | "utility" | "write";
      readonly statement: SqlStatement;
      readonly bound: BoundStatement;
      /** Whether SQLite updates `changes()` and `last_insert_rowid()`. */
      readonly isDataModification: boolean;
    };

/**
 * Returns the text of an SQL source.
 *
 * @param source - SQL text, or the ID of a stored one.
 * @param context - Client settings that provide the stored texts.
 * @returns The SQL text.
 * @throws {@link HranaError} `STORED_SQL_NOT_FOUND` if it refers to an unknown ID.
 */
export function resolveSql(source: SqlSource, context: ExecutionContext): string {
  if ("sql" in source) return source.sql;
  const sql = context.getStoredSql(source.sqlId);
  if (sql === undefined) {
    throw new HranaError("STORED_SQL_NOT_FOUND", `No SQL text is stored with ID ${source.sqlId}`);
  }
  return sql;
}

/**
 * Checks and binds a single statement.
 *
 * @param statement - Statement to prepare.
 * @param args - Positional arguments.
 * @param namedArgs - Named arguments. The prefix of their names is optional.
 * @param context - Client settings, which decide whether writes are permitted.
 * @returns The transaction command, or the bound statement with its kind.
 * @throws {@link HranaError} if the statement is not permitted, or if its arguments do not match.
 */
export function prepareStatement(
  statement: SqlStatement,
  args: readonly HranaValue[],
  namedArgs: readonly HranaNamedArg[],
  context: ExecutionContext,
): PreparedStatement {
  const bound = bindParameters(statement, args, namedArgs);
  // Read-only clients may use transactions, which matter only for the statements inside.
  const command = parseTransactionCommand(statement);
  if (command !== null) return { kind: "transaction", command };

  if (!context.rw) assertReadOnly(statement);
  assertNoRollbackConflict(statement);
  const keyword = statement.tokens[0]?.keyword;
  const isUtility = keyword === "PRAGMA" || keyword === "EXPLAIN";
  return {
    kind: isReadOnlyStatement(statement) ? "query" : isUtility ? "utility" : "write",
    statement,
    bound,
    isDataModification: isDataModification(statement.tokens),
  };
}

/**
 * Checks and binds the only statement of an `execute` request or batch step.
 *
 * @param stmt - Hrana statement with its SQL source and arguments.
 * @param context - Client settings, which decide whether writes are permitted.
 * @returns The transaction command, or the bound statement with its kind.
 * @throws {@link HranaError} `SQL_NO_STATEMENT` or `SQL_MANY_STATEMENTS` if there is not exactly
 * one statement, or any error of {@link prepareStatement}.
 */
export function prepareStmt(stmt: Stmt, context: ExecutionContext): PreparedStatement {
  const statements = splitStatements(resolveSql(stmt.source, context));
  const first = statements.next();
  if (first.done) {
    throw new HranaError("SQL_NO_STATEMENT", "The SQL text contains no statement");
  }
  if (!statements.next().done) {
    throw new HranaError("SQL_MANY_STATEMENTS", "The SQL text contains more than one statement");
  }
  return prepareStatement(first.value, stmt.args, stmt.namedArgs, context);
}
