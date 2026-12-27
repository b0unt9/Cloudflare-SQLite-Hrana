import { HranaError } from "../errors";
import { type Token, tokenize } from "./lexer";

/** Maximum statement length that Durable Object SQLite accepts. */
const MAX_STATEMENT_BYTES = 100_000;

/** A single SQL statement that is safe to pass to one `sql.exec()` call. */
export interface SqlStatement {
  /**
   * Statement text from its first token up to, but not including, its terminating semicolon.
   *
   * Trailing whitespace and comments are kept because SQLite stores them with the definition of an
   * index.
   */
  readonly sql: string;
  /** Tokens other than whitespace and comments, with offsets relative to {@link sql}. */
  readonly tokens: readonly Token[];
  /** Whether the statement contains whitespace that only SQLite's tokenizer recognizes as such. */
  readonly hasUnusualWhitespace: boolean;
}

/**
 * Returns the index of the first token after an optional `EXPLAIN [QUERY PLAN]` prefix.
 *
 * @param tokens - Tokens of a statement.
 * @returns 0 without the prefix, 1 after `EXPLAIN`, or 3 after `EXPLAIN QUERY PLAN`.
 */
export function skipExplain(tokens: readonly Token[]): number {
  if (tokens[0]?.keyword !== "EXPLAIN") return 0;
  return tokens[1]?.keyword === "QUERY" && tokens[2]?.keyword === "PLAN" ? 3 : 1;
}

function isCreateTrigger(tokens: readonly Token[]): boolean {
  let i = skipExplain(tokens);
  if (tokens[i++]?.keyword !== "CREATE") return false;
  if (tokens[i]?.keyword === "TEMP" || tokens[i]?.keyword === "TEMPORARY") i++;
  return tokens[i]?.keyword === "TRIGGER";
}

/**
 * Reports whether a semicolon that follows the given tokens terminates the statement.
 *
 * The body of a trigger contains semicolons of its own and ends with `; END`.
 */
function isTerminated(tokens: readonly Token[]): boolean {
  if (!isCreateTrigger(tokens)) return true;
  return tokens.at(-1)?.keyword === "END" && tokens.at(-2)?.text === ";";
}

/**
 * Splits SQL text into individual statements.
 *
 * Passing several statements to one `sql.exec()` call can leave a cursor open, after which schema
 * changes fail with `SQLITE_LOCKED`. It also fails when only a comment follows the last semicolon.
 * Executing the returned statements one by one avoids both problems.
 *
 * Text that is not valid SQL is returned as is, so that SQLite reports the error.
 *
 * Statements are read on demand. The tokens of a long script would exceed the memory limit of the
 * Durable Object, so callers should not keep the statements of a script longer than necessary.
 *
 * @param sql - SQL text with any number of statements.
 * @returns A generator of the statements in order. Empty statements are omitted.
 * @throws {@link HranaError} `SQL_PARSE_ERROR` if the text contains a NUL character, at which
 * SQLite would silently stop reading, or `SQLITE_TOOBIG` when it reaches a statement that is too long.
 */
export function* splitStatements(sql: string): Generator<SqlStatement, void> {
  if (sql.includes("\0")) {
    throw new HranaError("SQL_PARSE_ERROR", "SQL text must not contain NUL characters");
  }

  let base = 0;
  let tokens: Token[] = [];
  let hasUnusualWhitespace = false;
  const finish = (end: number): SqlStatement => ({
    sql: sql.slice(base, end),
    tokens,
    hasUnusualWhitespace,
  });

  for (const token of tokenize(sql)) {
    if (token.text === ";" && isTerminated(tokens)) {
      if (tokens.length > 0) yield finish(token.start);
      tokens = [];
      hasUnusualWhitespace = false;
      continue;
    }
    if (token.kind === "space") {
      hasUnusualWhitespace ||= /[\v\uFEFF]/.test(token.text);
    } else if (token.kind !== "comment") {
      if (tokens.length === 0) base = token.start;
      tokens.push({ ...token, start: token.start - base });
    }
    // SQLite would reject the statement as well, but only after all of its tokens were collected.
    if (tokens.length > 0 && token.start + token.text.length - base > MAX_STATEMENT_BYTES) {
      throw new HranaError("SQLITE_TOOBIG", "statement too long");
    }
  }
  if (tokens.length > 0) yield finish(sql.length);
}
