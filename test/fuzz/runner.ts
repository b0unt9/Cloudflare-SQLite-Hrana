import { HranaError } from "../../src/worker/errors";
import type { HranaNamedArg, HranaValue } from "../../src/worker/hrana/value";
import { bindParameters } from "../../src/worker/sql/binder";
import { isReadOnlyStatement } from "../../src/worker/sql/read-only";
import { assertNoRollbackConflict } from "../../src/worker/sql/rollback-guard";
import { type SqlStatement, splitStatements } from "../../src/worker/sql/statement";
import { generateSql, SCHEMA } from "./generator";
import { Random } from "./random";

/** Counters that show how much of the input reached the code under test. */
export interface FuzzStats {
  cases: number;
  /** Inputs that the read-only guard permitted. */
  allowed: number;
  /** Permitted inputs that SQLite executed successfully. */
  allowedExecuted: number;
  /** Inputs that the guard denied and that did modify the database when executed anyway. */
  deniedMutating: number;
  /** Inputs whose split execution was compared with direct execution. */
  compared: number;
  /** Compared inputs with more than one statement that executed successfully. */
  comparedMultiStatement: number;
  /** Direct executions that failed because an earlier statement was still open. */
  locked: number;
}

/** The case that is running, which identifies the culprit if the Durable Object is reset. */
export interface FuzzProgress {
  caseIndex: number;
  sql: string;
}

/** A violated invariant. */
export interface FuzzFailure {
  readonly caseIndex: number;
  readonly sql: string;
  readonly reason: string;
}

/** Result of one batch of cases. */
export interface FuzzBatch {
  /** Index of the first case that has not run yet. */
  readonly next: number;
  readonly failure: FuzzFailure | null;
}

/** Observable effect of executing SQL. */
interface Outcome {
  readonly error: string | null;
  /** Rows of the last statement. */
  readonly rows: string;
  /** Contents of the database afterwards, before any rollback. */
  readonly state: string;
  /** Whether the contents or SQLite's change counter differ from before. */
  readonly mutated: boolean;
}

/** Result of one case. */
interface CaseResult {
  /** The violated invariant, if any. */
  readonly reason: string | null;
  /** Whether an execution was blocked by a statement that is still open. */
  readonly locked: boolean;
}

/** Thrown to make `transactionSync` undo a fuzz case. */
const ROLL_BACK = new Error("Roll back the fuzz case");
const LOCKED = /SQLITE_LOCKED|table is locked|can only be executed once at a time/;
const PASSED: CaseResult = { reason: null, locked: false };

function failed(reason: string): CaseResult {
  return { reason, locked: false };
}

/**
 * Removes the parts of an error message that depend on how the SQL was split.
 *
 * For example, SQLite reports `INSERT INTO t` as incomplete input, but `INSERT INTO t;` as a syntax
 * error near the semicolon.
 */
function normalizeError(message: string): string {
  if (/syntax error|incomplete input/.test(message)) return "syntax error";
  return message.replace(/ at offset \d+/, () => "");
}

function serializeRows(rows: Iterable<SqlStorageValue[]>): string {
  return JSON.stringify([...rows], (_key, value) =>
    value instanceof ArrayBuffer ? [...new Uint8Array(value)] : value,
  );
}

/** Serializes the schema and the contents of every table, including tables created by a case. */
function snapshot({ sql }: DurableObjectStorage): string {
  const schema = [
    ...sql.exec("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").raw(),
  ].filter(([, name]) => !String(name).startsWith("_cf_"));
  const contents = schema
    .filter(([type]) => type === "table")
    .map(([, name]) => {
      const quoted = String(name).replaceAll('"', () => '""');
      return serializeRows(sql.exec(`SELECT * FROM "${quoted}"`).raw());
    });
  return JSON.stringify([schema, contents]);
}

/** Binds a value to every parameter, so that parameterized inputs are executed as well. */
function bindAnything(statement: SqlStatement) {
  const value: HranaValue = { type: "integer", value: 2n };
  const names = new Set<string>();
  let positional = 0;
  for (const { kind, text } of statement.tokens) {
    if (kind !== "variable" || text.startsWith("#")) continue;
    if (!text.startsWith("?")) names.add(text);
    else positional = text === "?" ? positional + 1 : Math.max(positional, Number(text.slice(1)));
  }
  const args = Array.from({ length: Math.min(positional, 200) }, () => value);
  const namedArgs: HranaNamedArg[] = [...names].map((name) => ({ name, value }));
  return bindParameters(statement, args, namedArgs);
}

/**
 * Runs an action in a transaction, records its effect, and restores the baseline.
 *
 * The transaction is rolled back only if the action modified the database. A rollback requires an
 * exception, which takes workerd a hundred times longer than executing a statement.
 */
function observe(storage: DurableObjectStorage, baseline: string, action: () => string): Outcome {
  const countChanges = () => storage.sql.exec("SELECT total_changes() AS n").one().n;
  let outcome: Outcome | undefined;
  try {
    storage.transactionSync(() => {
      const changesBefore = countChanges();
      let error: string | null = null;
      let rows = "";
      try {
        rows = action();
      } catch (caught) {
        error = normalizeError((caught as Error).message);
      }
      const mutatedRows = countChanges() !== changesBefore;
      const state = snapshot(storage);
      outcome = { error, rows, state, mutated: mutatedRows || state !== baseline };
      if (outcome.mutated) throw ROLL_BACK;
    });
  } catch (caught) {
    if (caught !== ROLL_BACK) throw caught;
  }
  if (outcome === undefined) throw new Error("The fuzz case did not run");
  return outcome;
}

function executeSplit(storage: DurableObjectStorage, statements: readonly SqlStatement[]): string {
  let rows = "";
  for (const statement of statements) {
    const bound = bindAnything(statement);
    rows = serializeRows(storage.sql.exec(bound.sql, ...bound.params).raw());
  }
  return rows;
}

function executeDirect(storage: DurableObjectStorage, sql: string): string {
  return serializeRows(storage.sql.exec(sql).raw());
}

/**
 * Reports whether the input may be passed to a single `sql.exec()` call.
 *
 * workerd handles these inputs differently, although each of their statements works on its own:
 *
 * - it accepts parameters only in the last statement;
 * - it resets the Durable Object if a write that returns rows, or its `EXPLAIN`, is not the last
 *   statement;
 * - it skips a `\v` after a semicolon, which SQLite rejects at the start of a statement.
 */
function canExecuteDirectly(statements: readonly SqlStatement[]): boolean {
  const hasParameters = statements.some(({ tokens }) =>
    tokens.some((token) => token.kind === "variable"),
  );
  const returnsRowsFromWrite = statements
    .slice(0, -1)
    .some(({ tokens }) => tokens.some(({ keyword }) => /^(EXPLAIN|RETURNING)$/.test(keyword)));
  const startsWithVerticalTab = statements.some(({ sql }) => sql.startsWith("\v"));
  return !hasParameters && !returnsRowsFromWrite && !startsWithVerticalTab;
}

/** Compares the effect of split execution with that of direct execution. */
function compareOutcomes(
  split: Outcome,
  direct: Outcome,
  lastStatement: SqlStatement | undefined,
): string | null {
  if (direct.state !== split.state) return "Split execution left the database in another state";
  // workerd rejects input that ends with an empty statement, such as `SELECT 1; -- comment`.
  const endsEmpty = direct.error?.includes("SQL code did not contain a statement") ?? false;
  if (endsEmpty && split.error === null) return null;
  if (direct.error !== split.error) {
    return `Split execution reported "${split.error}" but direct execution "${direct.error}"`;
  }
  // Bytecode listings contain values that differ between two preparations of the same statement.
  if (lastStatement?.tokens[0]?.keyword === "EXPLAIN") return null;
  return direct.rows === split.rows ? null : "Split execution returned other rows";
}

/**
 * Checks one input.
 *
 * A lock only counts as a result if the Durable Object is fresh. Otherwise an earlier case may have
 * caused it, and the caller must repeat the case.
 */
function checkCase(
  storage: DurableObjectStorage,
  sql: string,
  baseline: string,
  isFresh: boolean,
  stats: FuzzStats,
): CaseResult {
  let statements: SqlStatement[];
  try {
    statements = [...splitStatements(sql)];
    // These inputs would reset the Durable Object, which is the reason they are blocked.
    statements.forEach(assertNoRollbackConflict);
  } catch (error) {
    if (error instanceof HranaError) return PASSED;
    throw error;
  }
  if (statements.length === 0) return PASSED;

  const split = observe(storage, baseline, () => executeSplit(storage, statements));
  if (split.error !== null && LOCKED.test(split.error)) {
    return { reason: isFresh ? "Split execution was blocked by a lock" : null, locked: true };
  }

  let direct: Outcome | null = null;
  let locked = false;
  if (canExecuteDirectly(statements)) {
    direct = observe(storage, baseline, () => executeDirect(storage, sql));
    locked = direct.error !== null && LOCKED.test(direct.error);
    if (locked && !isFresh) return { reason: null, locked };
  }

  // The guard must hold for the input as a whole as well as for its separate statements.
  if (statements.every(isReadOnlyStatement)) {
    stats.allowed++;
    if (split.error === null) stats.allowedExecuted++;
    if (split.mutated || direct?.mutated) {
      return failed("The read-only guard allowed a statement that modified the database");
    }
  } else if (split.state !== baseline) {
    stats.deniedMutating++;
  }

  if (locked) {
    stats.locked++;
  } else if (direct !== null) {
    stats.compared++;
    if (split.error === null && statements.length > 1) stats.comparedMultiStatement++;
    return { reason: compareOutcomes(split, direct, statements.at(-1)), locked };
  }
  return { reason: null, locked };
}

/**
 * Runs cases inside a new Durable Object until the batch ends, an invariant fails, or a lock occurs.
 *
 * Direct execution can leave a statement open, and its lock affects later cases. The batch ends when
 * that happens, so the caller must continue with another Durable Object from `next`.
 */
export function runBatch(
  storage: DurableObjectStorage,
  options: { seed: number; from: number; to: number; step: number },
  stats: FuzzStats,
  progress: FuzzProgress,
): FuzzBatch {
  for (const sql of SCHEMA) storage.sql.exec(sql);
  const baseline = snapshot(storage);
  let caseIndex = options.from;
  for (; caseIndex < options.to; caseIndex += options.step) {
    const isFresh = caseIndex === options.from;
    const sql = generateSql(new Random(options.seed, caseIndex));
    Object.assign(progress, { caseIndex, sql });
    let result: CaseResult;
    try {
      result = checkCase(storage, sql, baseline, isFresh, stats);
    } catch (error) {
      result = failed(`Unexpected error: ${(error as Error).message}`);
    }
    if (result.reason !== null) {
      return { next: caseIndex, failure: { caseIndex, sql, reason: result.reason } };
    }
    if (result.locked && !isFresh) break;
    stats.cases++;
    if (result.locked) {
      caseIndex += options.step;
      break;
    }
  }
  return { next: caseIndex, failure: null };
}
