import { HranaError } from "../errors";
import type {
  Batch,
  BatchResult,
  CursorEntry,
  SqlRequest,
  SqlResponse,
  SqlSource,
  Stmt,
  StmtResult,
} from "../hrana/protocol";
import { type SqlStatement, splitStatements } from "../sql/statement";
import {
  type BatchOptions,
  BatchRunner,
  collectSteps,
  type Step,
  type Steps,
} from "./batch-runner";
import type { ByteBudget } from "./byte-budget";
import { ConnectionSettings } from "./connection-settings";
import { ForeignKeyMonitor } from "./foreign-keys";
import {
  type ExecutionContext,
  prepareStatement,
  prepareStmt,
  resolveSql,
} from "./prepared-statement";

/** Where the SQL texts of a stream or connection are stored. */
export interface SqlStore {
  /**
   * Looks up a stored SQL text.
   *
   * @param sqlId - ID that the client chose.
   * @returns The SQL text, or `undefined` if the ID is not in use.
   */
  get(sqlId: number): string | undefined;
  /**
   * Stores an SQL text.
   *
   * @param sqlId - ID that the client chose. The caller must make sure that it is not in use.
   * @param sql - SQL text to store.
   * @throws {@link HranaError} `STORED_SQL_TOO_LARGE` if the text exceeds the size limit.
   */
  set(sqlId: number, sql: string): void;
  /**
   * Deletes an SQL text. Unknown IDs are ignored.
   *
   * @param sqlId - ID that the client chose.
   */
  delete(sqlId: number): void;
}

/** Turns the statements of a script into steps on demand, so that few are in memory at once. */
class ScriptSteps implements Steps {
  #index = -1;
  #step: Step | undefined;

  constructor(
    private readonly statements: Iterator<SqlStatement, void>,
    private readonly context: ExecutionContext,
  ) {}

  /** Returns a step. The index must not be smaller than in the previous call. */
  at(index: number): Step | undefined {
    for (; this.#index < index; this.#index++) {
      const next = this.statements.next();
      this.#step = next.done
        ? undefined
        : {
            condition: null,
            wantRows: false,
            prepare: () => prepareStatement(next.value, [], [], this.context),
          };
    }
    return this.#step;
  }
}

/** Executes Hrana requests against the SQLite database of a Durable Object. */
export class SqlEngine {
  readonly #foreignKeys: ForeignKeyMonitor;
  readonly #settings: ConnectionSettings;

  /**
   * Creates the only engine of a Durable Object. It tracks connection settings, so there must not
   * be a second one.
   *
   * @param storage - Storage of the Durable Object.
   */
  constructor(private readonly storage: DurableObjectStorage) {
    this.#foreignKeys = new ForeignKeyMonitor(storage.sql);
    this.#settings = new ConnectionSettings(storage.sql);
  }

  /**
   * Executes a request to completion.
   *
   * @param request - Request of any kind that HTTP and WebSocket have in common.
   * @param client - Permissions and capabilities of the client.
   * @param store - SQL texts of the client.
   * @param budget - Memory limit for the results.
   * @returns The response.
   * @throws {@link HranaError} if the request as a whole fails. Errors of batch steps are part of
   * the response instead.
   */
  handle(
    request: SqlRequest,
    client: Pick<ExecutionContext, "rw" | "supportsInfinity">,
    store: SqlStore,
    budget: ByteBudget,
  ): SqlResponse {
    const context = { ...client, getStoredSql: (sqlId: number) => store.get(sqlId) };
    switch (request.type) {
      case "execute":
        return { type: "execute", result: this.#execute(request.stmt, context, budget) };
      case "batch":
        return { type: "batch", result: this.#collectBatch(request.batch, context, budget) };
      case "sequence":
        this.#runSequence(request.source, context);
        return { type: "sequence" };
      case "describe":
        throw new HranaError(
          "DESCRIBE_NOT_SUPPORTED",
          "Durable Object SQLite cannot describe a statement without executing it",
        );
      case "store_sql":
        if (store.get(request.sqlId) !== undefined) {
          throw new HranaError("PROTOCOL_ERROR", `The SQL text ID ${request.sqlId} is in use`);
        }
        store.set(request.sqlId, request.sql);
        return { type: "store_sql" };
      case "close_sql":
        store.delete(request.sqlId);
        return { type: "close_sql" };
      case "get_autocommit":
        // Transactions cannot outlive the request that opens them.
        return { type: "get_autocommit", isAutocommit: true };
    }
  }

  /**
   * Executes a batch while its entries are consumed.
   *
   * @param batch - Steps to execute.
   * @param context - Settings of the client.
   * @param budget - Memory limit for all results, or `null` if they are streamed. Transactions are
   * subject to a limit of their own even then, because they have to be buffered.
   * @returns A generator of cursor entries. Returning it early releases its locks.
   * @throws {@link HranaError} `INTERACTIVE_TX_NOT_SUPPORTED` if a transaction remains open.
   */
  runBatch(
    batch: Batch,
    context: ExecutionContext,
    budget: ByteBudget | null,
  ): Generator<CursorEntry, void> {
    const steps = batch.steps.map(
      ({ condition, stmt }): Step => ({
        condition,
        wantRows: stmt.wantRows,
        prepare: () => prepareStmt(stmt, context),
      }),
    );
    return this.#run(steps, { context, budget, ignoreEntries: false, stopOnError: false });
  }

  #run(steps: Steps, options: BatchOptions): Generator<CursorEntry, void> {
    return new BatchRunner(this.storage, this.#foreignKeys, this.#settings, steps, options).run();
  }

  #collectBatch(batch: Batch, context: ExecutionContext, budget: ByteBudget): BatchResult {
    const restoreBudget = budget.checkpoint();
    try {
      return collectSteps(this.runBatch(batch, context, budget), batch.steps.length);
    } catch (error) {
      // The batch failed as a whole, so none of its results take up space in the response.
      restoreBudget();
      throw error;
    }
  }

  #execute(stmt: Stmt, context: ExecutionContext, budget: ByteBudget): StmtResult {
    const step: Step = {
      condition: null,
      wantRows: stmt.wantRows,
      prepare: () => prepareStmt(stmt, context),
    };
    const options = { context, budget, ignoreEntries: false, stopOnError: true };
    const entries = this.#run([step], options);
    const [result] = collectSteps(entries, 1).stepResults;
    if (!result) throw new Error("The statement produced no result");
    return result;
  }

  #runSequence(source: SqlSource, context: ExecutionContext): void {
    const steps = new ScriptSteps(splitStatements(resolveSql(source, context)), context);
    const options = { context, budget: null, ignoreEntries: true, stopOnError: true };
    const entries = this.#run(steps, options);
    while (!entries.next().done);
  }

  /**
   * Restores the default connection settings, which would otherwise affect other clients.
   *
   * Must be called after every request. Foreign keys need {@link resetForeignKeys} in addition.
   */
  resetSettings(): void {
    this.#foreignKeys.stopDeferring();
    this.#settings.reset();
  }

  /** Whether a client has disabled foreign keys, which affects all other clients as well. */
  get needsForeignKeyReset(): boolean {
    return this.#foreignKeys.isDisabled;
  }

  /**
   * Enables foreign keys again after a client disabled them.
   *
   * SQLite ignores this setting inside a transaction, so this first waits until `workerd` has
   * committed the writes of the request. No other request may run in the meantime.
   */
  async resetForeignKeys(): Promise<void> {
    await this.storage.sync();
    this.#foreignKeys.enable();
  }

  /** Must be called after the database has been deleted. */
  afterDeletion(): void {
    this.#foreignKeys.reset();
  }
}
