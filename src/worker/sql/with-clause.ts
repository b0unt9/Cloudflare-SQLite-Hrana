import type { Token } from "./lexer";

/** Returns the index after the parenthesis that closes the one at `open`, or -1. */
function skipParentheses(tokens: readonly Token[], open: number): number {
  if (tokens[open]?.text !== "(") return -1;
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    const text = tokens[i]?.text;
    if (text === "(") depth++;
    else if (text === ")" && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Finds the statement that follows the common table expressions of a `WITH` clause.
 *
 * @param tokens - Tokens of a statement that starts with `WITH`.
 * @returns The index of the first token of that statement, or -1 if the clause is malformed.
 */
export function findWithBody(tokens: readonly Token[]): number {
  let i = tokens[1]?.keyword === "RECURSIVE" ? 2 : 1;
  for (;;) {
    const name = tokens[i++];
    if (name?.kind !== "word" && name?.kind !== "quoted" && name?.kind !== "string") return -1;
    if (tokens[i]?.text === "(") {
      i = skipParentheses(tokens, i);
      if (i === -1) return -1;
    }
    if (tokens[i++]?.keyword !== "AS") return -1;
    if (tokens[i]?.keyword === "NOT") i++;
    if (tokens[i]?.keyword === "MATERIALIZED") i++;
    i = skipParentheses(tokens, i);
    if (i === -1) return -1;
    if (tokens[i]?.text !== ",") return i;
    i++;
  }
}

const DML_KEYWORDS = new Set(["INSERT", "REPLACE", "UPDATE", "DELETE"]);

/**
 * Reports whether a statement inserts, updates or deletes rows.
 *
 * @param tokens - Tokens of the statement.
 * @returns `true` for `INSERT`, `REPLACE`, `UPDATE` and `DELETE`, with or without a `WITH` clause.
 */
export function isDataModification(tokens: readonly Token[]): boolean {
  const main = tokens[0]?.keyword === "WITH" ? tokens[findWithBody(tokens)] : tokens[0];
  return main !== undefined && DML_KEYWORDS.has(main.keyword);
}
