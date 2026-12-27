import { HranaError } from "../errors";
import { asciiUpperCase, type Token, unquote } from "./lexer";
import { type SqlStatement, skipExplain } from "./statement";
import { findWithBody } from "./with-clause";

/** Pragmas whose parenthesized argument selects what to inspect. */
const PRAGMAS_WITH_ARGUMENT = new Set([
  "TABLE_LIST",
  "TABLE_INFO",
  "TABLE_XINFO",
  "INDEX_LIST",
  "INDEX_INFO",
  "INDEX_XINFO",
  "FOREIGN_KEY_LIST",
]);

/**
 * Pragmas that are read-only only without an argument.
 *
 * SQLite treats `PRAGMA name(value)` as `PRAGMA name = value`, so `PRAGMA schema_version(1)` writes.
 */
const PRAGMAS_WITHOUT_ARGUMENT = new Set([
  "DATABASE_LIST",
  "COLLATION_LIST",
  "FUNCTION_LIST",
  "MODULE_LIST",
  "PRAGMA_LIST",
  "COMPILE_OPTIONS",
  "ENCODING",
  "DATA_VERSION",
  "SCHEMA_VERSION",
  "FREELIST_COUNT",
  "PAGE_COUNT",
  "PAGE_SIZE",
]);

/** Reserved words that never occur in a valid query, not even as an identifier. */
const MUTATING_KEYWORDS = new Set(["INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER"]);

/** Functions of some SQLite builds that act on something other than their result. */
const UNSAFE_FUNCTIONS = new Set(["LOAD_EXTENSION", "FTS3_TOKENIZER", "WRITEFILE", "EDIT"]);

/**
 * Reports whether a name refers to a pragma through its table-valued function.
 *
 * Such a query looks like a pure `SELECT`, yet `SELECT * FROM pragma_optimize` writes to the
 * database. SQLite accepts a string literal as a table name, so literals are checked as well.
 */
function isUnsafePragmaTable(name: string, next: Token | undefined): boolean {
  if (!name.startsWith("PRAGMA_")) return false;
  const pragma = name.slice("PRAGMA_".length);
  if (PRAGMAS_WITH_ARGUMENT.has(pragma)) return false;
  return !PRAGMAS_WITHOUT_ARGUMENT.has(pragma) || next?.text === "(";
}

/** Checks every token of a query, whatever its position. */
function hasOnlySafeTokens(tokens: readonly Token[]): boolean {
  return tokens.every((token, i) => {
    if (token.kind === "illegal" || token.text === ";") return false;
    if (MUTATING_KEYWORDS.has(token.keyword)) return false;
    if (token.kind !== "word" && token.kind !== "quoted" && token.kind !== "string") return true;
    const next = tokens[i + 1];
    const name = asciiUpperCase(unquote(token));
    if (UNSAFE_FUNCTIONS.has(name) && next?.text === "(") return false;
    return !isUnsafePragmaTable(name, next);
  });
}

function isReadOnlyPragma(tokens: readonly Token[]): boolean {
  // PRAGMA [schema .] name [( argument )]
  const nameIndex = tokens[2]?.text === "." ? 3 : 1;
  const pragma = tokens[nameIndex]?.keyword ?? "";
  const rest = tokens.slice(nameIndex + 1);
  if (rest.length === 0) {
    return PRAGMAS_WITH_ARGUMENT.has(pragma) || PRAGMAS_WITHOUT_ARGUMENT.has(pragma);
  }
  const argument = rest[1]?.kind;
  return (
    PRAGMAS_WITH_ARGUMENT.has(pragma) &&
    rest.length === 3 &&
    rest[0]?.text === "(" &&
    (argument === "word" || argument === "quoted" || argument === "string") &&
    rest[2]?.text === ")"
  );
}

/**
 * Reports whether a statement is known not to modify the database.
 *
 * This is an allowlist: anything unfamiliar, malformed or ambiguous counts as a write. Durable
 * Object SQLite offers no read-only connections, so nothing else enforces read-only tokens.
 *
 * @param statement - Statement to check.
 * @returns `true` only for `SELECT`, `VALUES`, `WITH ... SELECT`, allowlisted inspection pragmas,
 * and `EXPLAIN` of any of these.
 */
export function isReadOnlyStatement(statement: SqlStatement): boolean {
  if (statement.hasUnusualWhitespace) return false;
  const tokens = statement.tokens.slice(skipExplain(statement.tokens));
  if (!hasOnlySafeTokens(tokens)) return false;

  switch (tokens[0]?.keyword) {
    case "SELECT":
    case "VALUES":
      return true;
    case "WITH":
      return tokens[findWithBody(tokens)]?.keyword === "SELECT";
    case "PRAGMA":
      return isReadOnlyPragma(tokens);
    default:
      return false;
  }
}

/**
 * Rejects a statement that a read-only token may not execute.
 *
 * @param statement - Statement to check before execution.
 * @throws {@link HranaError} `SQLITE_READONLY` unless the statement is known to be read-only.
 */
export function assertReadOnly(statement: SqlStatement): void {
  if (!isReadOnlyStatement(statement)) {
    throw new HranaError(
      "SQLITE_READONLY",
      "API key is read-only and does not permit this statement",
    );
  }
}
