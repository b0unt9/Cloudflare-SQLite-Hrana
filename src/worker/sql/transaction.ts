import { HranaError } from "../errors";
import { asciiUpperCase, type Token, unquote } from "./lexer";
import type { SqlStatement } from "./statement";

/** A transaction control statement. Savepoint names are folded, as SQLite ignores their case. */
export type TransactionCommand =
  | { readonly type: "begin" }
  | { readonly type: "commit" }
  | { readonly type: "rollback" }
  | { readonly type: "savepoint"; readonly name: string }
  | { readonly type: "release"; readonly name: string }
  | { readonly type: "rollback_to"; readonly name: string };

const CONTROL_KEYWORDS = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"]);

/** Reads the tokens of a transaction control statement from left to right. */
class TokenReader {
  #index = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  get done(): boolean {
    return this.#index >= this.tokens.length;
  }

  /** Reports whether the next token is the given keyword. */
  peek(keyword: string): boolean {
    return this.tokens[this.#index]?.keyword === keyword;
  }

  /** Consumes the next token if it is one of the given keywords. */
  accept(...keywords: string[]): boolean {
    if (!keywords.some((keyword) => this.peek(keyword))) return false;
    this.#index++;
    return true;
  }

  /** Consumes a name, or returns `null` if the next token cannot be one. */
  name(): string | null {
    const token = this.tokens[this.#index];
    if (token?.kind !== "word" && token?.kind !== "quoted" && token?.kind !== "string") return null;
    this.#index++;
    return asciiUpperCase(unquote(token));
  }
}

function parse(reader: TokenReader): TransactionCommand | null {
  if (reader.accept("BEGIN")) {
    reader.accept("DEFERRED", "IMMEDIATE", "EXCLUSIVE");
    if (reader.accept("TRANSACTION")) reader.name();
    return { type: "begin" };
  }
  if (reader.accept("COMMIT", "END")) {
    if (reader.accept("TRANSACTION")) reader.name();
    return { type: "commit" };
  }
  if (reader.accept("ROLLBACK")) {
    // ROLLBACK [TRANSACTION [name]] [TO [SAVEPOINT] name]
    if (reader.accept("TRANSACTION") && !reader.peek("TO")) reader.name();
    if (!reader.accept("TO")) return { type: "rollback" };
    reader.accept("SAVEPOINT");
    const name = reader.name();
    return name === null ? null : { type: "rollback_to", name };
  }
  if (reader.accept("SAVEPOINT")) {
    const name = reader.name();
    return name === null ? null : { type: "savepoint", name };
  }
  reader.accept("RELEASE");
  reader.accept("SAVEPOINT");
  const name = reader.name();
  return name === null ? null : { type: "release", name };
}

/**
 * Recognizes transaction control statements.
 *
 * Durable Object SQLite refuses to run them, so the execution engine has to emulate them.
 *
 * @param statement - Statement to classify.
 * @returns The parsed command, or `null` if the statement does not control a transaction.
 * @throws {@link HranaError} `SQL_PARSE_ERROR` if the statement starts like a transaction control
 * statement but is malformed.
 */
export function parseTransactionCommand(statement: SqlStatement): TransactionCommand | null {
  const first = statement.tokens[0];
  if (first === undefined || !CONTROL_KEYWORDS.has(first.keyword)) return null;
  const reader = new TokenReader(statement.tokens);
  const command = parse(reader);
  if (command === null || !reader.done) {
    throw new HranaError("SQL_PARSE_ERROR", `Malformed ${first.keyword} statement`);
  }
  return command;
}
