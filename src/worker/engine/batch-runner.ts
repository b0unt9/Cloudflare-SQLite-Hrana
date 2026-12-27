import { HranaError, type HranaErrorInfo, toErrorInfo } from "../errors";
import type { BatchCond, CursorEntry, Row } from "../hrana/protocol";
import { ByteBudget } from "./byte-budget";
import type { ConnectionSettings } from "./connection-settings";
import type { ForeignKeyMonitor } from "./foreign-keys";
import type { ExecutionContext, PreparedStatement } from "./prepared-statement";
import { fromSqliteError } from "./sqlite-error";

/** A step of a batch or a statement of a sequence. */
export interface Step {
  readonly condition: BatchCond | null;
  readonly wantRows: boolean;
  /** Checks and binds the statement. Called only if the step runs. */
  readonly prepare: () => PreparedStatement;
}

/** Steps in order. The runner only reads the current step and never returns to an earlier one. */
export type Steps = Pick<readonly Step[], "at">;

/** Settings of a {@link BatchRunner}. */
export interface BatchOptions {
  readonly context: ExecutionContext;
  /** Memory limit for all results, or `null` if the consumer streams or ignores them. */
  readonly budget: ByteBudget | null;
  /** Whether the consumer ignores all entries, so that there is no need to buffer them. */
  readonly ignoreEntries: boolean;
  /** Whether to throw the first error and undo an open transaction, instead of reporting it. */
  readonly stopOnError: boolean;
}

type ExecutableStatement = Exclude<PreparedStatement, { kind: "transaction" }>;
type Emit = (entry: CursorEntry) => void;

/** How control leaves the steps inside a transaction scope. */
type ScopeExit =
  | { readonly type: "commit" }
  | { readonly type: "rollback" }
  /** Commits every scope from `depth` inwards into the enclosing one. */
  | { readonly type: "release"; readonly depth: number }
  /** Undoes every scope from `depth` inwards, then continues inside a new scope at `depth`. */
  | { readonly type: "rollback_to"; readonly depth: number }
  /** The steps ended while the transaction was still open. */
  | { readonly type: "unclosed" };

/** Maximum number of nested savepoints, which bounds the recursion that emulates them. */
const MAX_SCOPE_DEPTH = 100;

/** Thrown to make `transactionSync()` roll back. */
const ROLL_BACK = new Error("Roll back the transaction scope");

function sqliteError(message: string): HranaError {
  return new HranaError("SQLITE_ERROR", message);
}

/**
 * Runs the steps of one batch and emulates transactions among them.
 *
 * Durable Object SQLite does not execute `BEGIN` or `SAVEPOINT`. Instead, it offers
 * `transactionSync(callback)`, whose callback has to contain the whole transaction. The runner
 * therefore executes the steps from an opening statement up to the matching `COMMIT`, `ROLLBACK` or
 * `RELEASE` inside such a callback, and uses nested callbacks for nested savepoints.
 *
 * Because the callback is synchronous, results of a transaction are buffered. Rows of queries
 * outside of a transaction are read lazily.
 */
export class BatchRunner {
  /** Index of the next step. */
  #next = 0;
  readonly #outcomes: ("ok" | "error" | undefined)[] = [];
  /** Names of the open scopes from the outside in. The scope of `BEGIN` has no name. */
  readonly #scopes: (string | null)[] = [];

  /**
   * Prepares a batch. Nothing runs until the entries of {@link run} are consumed.
   *
   * @param storage - Storage of the database.
   * @param foreignKeys - Monitor shared by all batches of the database.
   * @param settings - Connection settings shared by all batches of the database.
   * @param steps - Steps to execute in order.
   * @param options - Client context, memory limit and error handling.
   */
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly foreignKeys: ForeignKeyMonitor,
    private readonly settings: ConnectionSettings,
    private readonly steps: Steps,
    private readonly options: BatchOptions,
  ) {}

  /**
   * Executes the batch while its entries are consumed.
   *
   * @returns A generator of cursor entries. Returning it early closes the open SQLite cursor.
   * @throws {@link HranaError} `INTERACTIVE_TX_NOT_SUPPORTED` if a transaction is still open after
   * the last step. The transaction is rolled back, and none of its entries are produced. Also throws
   * `RESPONSE_TOO_LARGE` if not even the error of a step fits into the response.
   */
  *run(): Generator<CursorEntry, void> {
    for (let step = this.#current; step !== undefined; step = this.#current) {
      const index = this.#next;
      if (!this.#evaluate(step.condition)) {
        this.#next++;
        continue;
      }
      let prepared: PreparedStatement;
      try {
        prepared = step.prepare();
        if (prepared.kind === "transaction") this.#assertOpensTransaction(prepared);
      } catch (error) {
        yield this.#fail(index, error);
        continue;
      }
      if (prepared.kind === "transaction") {
        yield* this.#runTransaction();
      } else if (prepared.kind === "write") {
        const entries: CursorEntry[] = [];
        this.#bufferBudget = new ByteBudget();
        this.#runBuffered(index, prepared, step.wantRows, (entry) => entries.push(entry));
        yield* entries;
      } else {
        yield* this.#runLazily(index, prepared, step.wantRows);
      }
    }
  }

  /** The next step, or `undefined` after the last one. */
  get #current(): Step | undefined {
    return this.steps.at(this.#next);
  }

  #assertOpensTransaction({ command }: Extract<PreparedStatement, { kind: "transaction" }>): void {
    switch (command.type) {
      case "commit":
      case "rollback":
        throw sqliteError(`cannot ${command.type} - no transaction is active`);
      case "release":
      case "rollback_to":
        throw sqliteError(`no such savepoint: ${command.name}`);
    }
  }

  #evaluate(condition: BatchCond | null): boolean {
    if (condition === null) return true;
    switch (condition.type) {
      case "ok":
      case "error":
        return this.#outcomes[condition.step] === condition.type;
      case "not":
        return !this.#evaluate(condition.cond);
      case "and":
        return condition.conds.every((nested) => this.#evaluate(nested));
      case "or":
        return condition.conds.some((nested) => this.#evaluate(nested));
      case "is_autocommit":
        return this.#scopes.length === 0;
    }
  }

  /** Records the success of a step and moves on. */
  #succeed(index: number): void {
    this.#outcomes[index] = "ok";
    this.#next = index + 1;
  }

  /** Records the failure of a step and moves on, or throws if the batch has to stop. */
  #fail(index: number, error: unknown): CursorEntry {
    if (this.options.stopOnError) throw error;
    const entry: CursorEntry = { type: "step_error", step: index, error: toErrorInfo(error) };
    this.#budget?.consume(entry);
    this.#outcomes[index] = "error";
    this.#next = index + 1;
    return entry;
  }

  /** Limits the entries that are buffered, or is `null` while they are streamed or ignored. */
  get #budget(): ByteBudget | null {
    if (this.options.ignoreEntries) return null;
    return this.options.budget ?? (this.#scopes.length > 0 ? this.#bufferBudget : null);
  }

  /** Limits the results of a transaction or write even if the consumer streams them. */
  #bufferBudget = new ByteBudget();

  /** Executes a statement and yields its columns and rows. */
  *#read(
    index: number,
    { kind, statement, bound }: ExecutableStatement,
    wantRows: boolean,
    budget: ByteBudget | null,
  ): Generator<CursorEntry, void> {
    let cursor: SqlStorageCursor<Record<string, SqlStorageValue>> | undefined;
    try {
      cursor = this.storage.sql.exec(bound.sql, ...bound.params);
      if (kind === "utility") {
        // The consumer may abandon the cursor at any yield, so take note of new settings before.
        this.foreignKeys.afterStatement(statement);
        this.settings.afterStatement(statement);
      }
      const begin: CursorEntry = { type: "step_begin", step: index, columns: cursor.columnNames };
      budget?.consume(begin);
      yield begin;
      for (const row of cursor.raw()) {
        // The statement has to run to completion even if nobody wants its rows.
        if (!wantRows) continue;
        this.#assertEncodable(row);
        const entry: CursorEntry = { type: "row", row };
        budget?.consume(entry);
        yield entry;
      }
    } catch (error) {
      throw fromSqliteError(error);
    } finally {
      // An open cursor would lock its tables against schema changes.
      cursor?.close();
    }
  }

  #assertEncodable(row: Row): void {
    if (this.options.context.supportsInfinity) return;
    if (row.some((value) => value === Infinity || value === -Infinity)) {
      throw new HranaError("FLOAT_NOT_FINITE", "JSON cannot represent an infinite number");
    }
  }

  /** Runs a statement outside of a transaction and yields rows as they are read. */
  *#runLazily(
    index: number,
    prepared: ExecutableStatement,
    wantRows: boolean,
  ): Generator<CursorEntry, void> {
    const restoreBudget = this.options.budget?.checkpoint();
    try {
      yield* this.#read(index, prepared, wantRows, this.options.budget);
    } catch (error) {
      restoreBudget?.();
      yield this.#fail(index, error);
      return;
    }
    this.#succeed(index);
    yield { type: "step_end", affectedRowCount: 0, lastInsertRowid: null };
  }

  /** Runs a statement to completion and emits its entries, or a single error. */
  #runBuffered(index: number, prepared: ExecutableStatement, wantRows: boolean, emit: Emit): void {
    const budget = this.options.ignoreEntries ? null : (this.options.budget ?? this.#bufferBudget);
    const restoreBudget = budget?.checkpoint();
    let entries: CursorEntry[];
    try {
      entries =
        prepared.kind === "write"
          ? this.#write(index, prepared, wantRows, budget)
          : this.#collect(index, prepared, wantRows, budget);
    } catch (error) {
      restoreBudget?.();
      emit(this.#fail(index, error));
      return;
    }
    this.#succeed(index);
    for (const entry of entries) emit(entry);
  }

  #collect(
    index: number,
    prepared: ExecutableStatement,
    wantRows: boolean,
    budget: ByteBudget | null,
  ): CursorEntry[] {
    const entries = [...this.#read(index, prepared, wantRows, budget)];
    entries.push({ type: "step_end", ...this.#readCounts(prepared) });
    return entries;
  }

  /**
   * Runs a statement that may write, inside its own scope.
   *
   * The scope is undone if the result cannot be returned, so that a failed step has no effect. An
   * error of SQLite itself does not undo the scope: SQLite has already reverted the statement, and
   * `INSERT OR FAIL` deliberately keeps the rows inserted before the conflict.
   */
  #write(
    index: number,
    prepared: ExecutableStatement,
    wantRows: boolean,
    budget: ByteBudget | null,
  ): CursorEntry[] {
    const isAutocommit = this.#scopes.length === 0;
    let sqliteFailure: HranaError | undefined;
    try {
      const entries = this.storage.transactionSync(() => {
        let result: CursorEntry[] = [];
        this.foreignKeys.beforeWrite(prepared.statement);
        try {
          result = this.#collect(index, prepared, wantRows, budget);
        } catch (error) {
          if (!(error instanceof HranaError) || !error.code.startsWith("SQLITE_")) throw error;
          sqliteFailure = error;
        }
        this.foreignKeys.afterStatement(prepared.statement);
        if (isAutocommit) this.foreignKeys.assertCommittable();
        return result;
      });
      if (isAutocommit) this.foreignKeys.afterTransaction("commit");
      if (sqliteFailure !== undefined) throw sqliteFailure;
      return entries;
    } catch (error) {
      if (isAutocommit && error !== sqliteFailure) this.foreignKeys.afterTransaction("rollback");
      throw error;
    }
  }

  /**
   * Reads the effect of the statement that just ran.
   *
   * Only statements that modify data update these values. After any other statement they would be
   * stale, and querying them would be billed for nothing.
   */
  #readCounts(prepared: ExecutableStatement): {
    affectedRowCount: number;
    lastInsertRowid: bigint | null;
  } {
    if (!prepared.isDataModification || prepared.kind !== "write") {
      return { affectedRowCount: 0, lastInsertRowid: null };
    }
    // The row ID is read as text because a JavaScript number cannot hold every 64-bit integer.
    const { count, rowid } = this.storage.sql
      .exec<{ count: number; rowid: string }>(
        "SELECT changes() AS count, CAST(last_insert_rowid() AS TEXT) AS rowid",
      )
      .one();
    return { affectedRowCount: count, lastInsertRowid: BigInt(rowid) };
  }

  /** Runs the transaction that the next step opens, and returns its entries. */
  #runTransaction(): CursorEntry[] {
    const entries: CursorEntry[] = [];
    this.#bufferBudget = new ByteBudget();
    let outcome: "commit" | "rollback" = "rollback";
    try {
      const { ignoreEntries } = this.options;
      const exit = this.#openScope((entry) => {
        if (!ignoreEntries) entries.push(entry);
      });
      if (exit.type === "unclosed") {
        throw new HranaError(
          "INTERACTIVE_TX_NOT_SUPPORTED",
          "A transaction must begin and end in the same request; it was rolled back",
        );
      }
      if (exit.type !== "rollback") outcome = "commit";
    } finally {
      this.foreignKeys.afterTransaction(outcome);
    }
    return entries;
  }

  #emitCommandDone(index: number, emit: Emit): void {
    this.#succeed(index);
    emit({ type: "step_begin", step: index, columns: [] });
    emit({ type: "step_end", affectedRowCount: 0, lastInsertRowid: null });
  }

  /** Runs the steps of the scope that the next step opens with `BEGIN` or `SAVEPOINT`. */
  #openScope(emit: Emit): ScopeExit {
    const index = this.#next;
    const prepared = this.#current?.prepare();
    const command = prepared?.kind === "transaction" ? prepared.command : undefined;
    const depth = this.#scopes.length;
    this.#scopes.push(command?.type === "savepoint" ? command.name : null);
    try {
      this.#emitCommandDone(index, emit);
      for (;;) {
        const exit = this.#runScopeOnce(depth, emit);
        if (exit.type !== "rollback_to" || exit.depth !== depth) return exit;
      }
    } finally {
      this.#scopes.length = depth;
    }
  }

  /** Runs steps inside one `transactionSync()` call until control leaves the scope. */
  #runScopeOnce(depth: number, emit: Emit): ScopeExit {
    let exit: ScopeExit = { type: "unclosed" };
    const restoreForeignKeys = this.foreignKeys.checkpoint();
    try {
      this.storage.transactionSync(() => {
        exit = this.#runSteps(depth, emit);
        if (exit.type !== "commit" && exit.type !== "release") throw ROLL_BACK;
      });
    } catch (error) {
      if (error !== ROLL_BACK) throw error;
      restoreForeignKeys();
    }
    return exit;
  }

  /** Runs steps until one of them ends the scope at `depth`. */
  #runSteps(depth: number, emit: Emit): ScopeExit {
    for (let step = this.#current; step !== undefined; step = this.#current) {
      const index = this.#next;
      if (!this.#evaluate(step.condition)) {
        this.#next++;
        continue;
      }
      let exit: ScopeExit | null = null;
      try {
        const prepared = step.prepare();
        if (prepared.kind !== "transaction") {
          this.#runBuffered(index, prepared, step.wantRows, emit);
          continue;
        }
        exit = this.#resolveCommand(prepared.command);
      } catch (error) {
        // An error that stops the batch has to unwind through every open scope.
        emit(this.#fail(index, error));
        continue;
      }

      if (exit !== null) {
        this.#emitCommandDone(index, emit);
        return exit;
      }
      const inner = this.#openScope(emit);
      // Releasing the inner scope continues here. Any other exit concerns this scope as well.
      if (inner.type !== "release" || inner.depth !== depth + 1) return inner;
    }
    return { type: "unclosed" };
  }

  /** Returns how a command leaves the current scope, or `null` if it opens a nested one. */
  #resolveCommand(
    command: Extract<PreparedStatement, { kind: "transaction" }>["command"],
  ): ScopeExit | null {
    switch (command.type) {
      case "begin":
        throw sqliteError("cannot start a transaction within a transaction");
      case "savepoint":
        if (this.#scopes.length >= MAX_SCOPE_DEPTH) {
          throw sqliteError(`cannot nest more than ${MAX_SCOPE_DEPTH} savepoints`);
        }
        return null;
      case "commit":
        this.foreignKeys.assertCommittable();
        return { type: "commit" };
      case "rollback":
        return { type: "rollback" };
      case "release":
      case "rollback_to": {
        const depth = this.#scopes.lastIndexOf(command.name);
        if (depth === -1) throw sqliteError(`no such savepoint: ${command.name}`);
        // Releasing the outermost savepoint commits the transaction.
        if (command.type === "release" && depth === 0) this.foreignKeys.assertCommittable();
        return { type: command.type, depth };
      }
    }
  }
}

/**
 * Collects the entries of a batch into one result per step.
 *
 * @param entries - Entries of the batch. Iterating over them executes it, so its errors are thrown
 * here.
 * @param stepCount - Number of steps in the batch.
 * @returns Results and errors by step index. Both are `null` for a skipped step.
 */
export function collectSteps(entries: Iterable<CursorEntry>, stepCount: number) {
  const stepResults = new Array<{
    columns: readonly string[];
    rows: Row[];
    affectedRowCount: number;
    lastInsertRowid: bigint | null;
  } | null>(stepCount).fill(null);
  const stepErrors = new Array<HranaErrorInfo | null>(stepCount).fill(null);
  let step = 0;
  for (const entry of entries) {
    const result = stepResults[step];
    switch (entry.type) {
      case "step_begin":
        step = entry.step;
        stepResults[step] = {
          columns: entry.columns,
          rows: [],
          affectedRowCount: 0,
          lastInsertRowid: null,
        };
        break;
      case "row":
        result?.rows.push(entry.row);
        break;
      case "step_end":
        if (result) {
          result.affectedRowCount = entry.affectedRowCount;
          result.lastInsertRowid = entry.lastInsertRowid;
        }
        break;
      case "step_error":
        // Rows that were read before the error are not part of the result.
        stepResults[entry.step] = null;
        stepErrors[entry.step] = entry.error;
        break;
    }
  }
  return { stepResults, stepErrors };
}
