import type { HranaAuth } from "../../src/worker/auth/hrana-auth";
import type { Batch, BatchCond, Stmt } from "../../src/worker/hrana/protocol";
import type { HranaNamedArg, HranaValue } from "../../src/worker/hrana/value";

export const int = (value: number | bigint): HranaValue => ({
  type: "integer",
  value: BigInt(value),
});
export const text = (value: string): HranaValue => ({ type: "text", value });

/** Creates a statement with positional and named arguments. */
export function stmt(
  sql: string,
  args: readonly HranaValue[] = [],
  namedArgs: readonly HranaNamedArg[] = [],
): Stmt {
  return { source: { sql }, args, namedArgs, wantRows: true };
}

/** Creates a batch from SQL texts, optionally paired with a condition. */
export function batch(...steps: (string | [string, BatchCond])[]): Batch {
  return {
    steps: steps.map((step) =>
      typeof step === "string"
        ? { condition: null, stmt: stmt(step) }
        : { condition: step[1], stmt: stmt(step[0]) },
    ),
  };
}

/** Creates the batch that `@libsql/client` sends for `client.batch(statements)`. */
export function clientBatch(...statements: string[]): Batch {
  const commit = statements.length + 1;
  return batch(
    "BEGIN IMMEDIATE",
    ...statements.map((sql, i): [string, BatchCond] => [sql, { type: "ok", step: i }]),
    ["COMMIT", { type: "ok", step: commit - 1 }],
    ["ROLLBACK", { type: "not", cond: { type: "ok", step: commit } }],
  );
}

export const READ_WRITE: HranaAuth = {
  jti: "rw-token",
  databaseUuid: "db",
  rw: true,
  expiresAt: null,
};
export const READ_ONLY: HranaAuth = { ...READ_WRITE, jti: "ro-token", rw: false };

export const UNICODE_SAMPLES = [
  "한국어 日本語 中文",
  "مرحبا שלום",
  "Привет, мир",
  "e\u0301 👩‍👩‍👧 🌍",
  "\u2028\ufeff\0'\"\\\n",
];
