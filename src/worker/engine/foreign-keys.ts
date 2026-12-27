import { HranaError } from "../errors";
import { type SqlStatement, skipExplain } from "../sql/statement";

const SCHEMA_KEYWORDS = new Set(["CREATE", "ALTER", "DROP"]);

/** Result of `PRAGMA foreign_key_check`. */
interface Violations {
  readonly count: number;
  /** Whether SQLite was able to check every table. */
  readonly isComplete: boolean;
}

/** Reports whether a statement creates or changes a table or index. */
function isDefinition({ tokens }: SqlStatement): boolean {
  return tokens[0]?.keyword === "CREATE" || tokens[0]?.keyword === "ALTER";
}

/**
 * Detects violations of deferred foreign keys before a transaction commits.
 *
 * `workerd` commits its own transaction after the request has run. If SQLite still counts deferred
 * violations at that point, `workerd` resets the whole Durable Object and disconnects every client,
 * instead of reporting an error. SQLite offers no way to query its counter, so this compares the
 * results of `PRAGMA foreign_key_check` before and after a transaction, and then clears the counter.
 *
 * Clearing it is essential, because the counter can be positive although no violation was added. For
 * example, replacing a parent table counts its child rows when the old table is dropped, but renaming
 * the new table does not discount them.
 *
 * The check reads all rows of child tables, so it only runs while constraints can actually be
 * deferred. This class also tracks foreign key settings, which all clients share because a Durable
 * Object has a single SQLite connection.
 */
export class ForeignKeyMonitor {
  /** Value of `PRAGMA foreign_keys`. */
  #enabled = true;
  /** Value of `PRAGMA defer_foreign_keys`. */
  #deferAll = false;
  /** Whether a table declares a deferred foreign key, or `null` if that is not known. */
  #schemaDefers: boolean | null = null;
  /** Violations that are not the fault of the current transaction, or `null` if not known. */
  #baseline: Violations | null = null;
  /** Whether SQLite may have counted violations in the current transaction. */
  #isTracking = false;
  /** Number of violations before the definition that is being executed. */
  #countBeforeDefinition: number | null = null;

  /**
   * Assumes the default settings of a new connection, where foreign keys are enforced.
   *
   * @param sql - SQLite connection of the database.
   */
  constructor(private readonly sql: SqlStorage) {}

  /** Whether a client has disabled foreign keys. */
  get isDisabled(): boolean {
    return !this.#enabled;
  }

  /**
   * Must be called before every statement that may write.
   *
   * @param statement - Statement that is about to run.
   */
  beforeWrite(statement: SqlStatement): void {
    this.#countBeforeDefinition = null;
    if (!this.#canDefer()) return;
    this.#isTracking = true;
    this.#baseline ??= this.#findViolations();
    // Creating a missing index can reveal violations that could not be checked before.
    if (!this.#baseline.isComplete && isDefinition(statement)) {
      this.#countBeforeDefinition = this.#findViolations().count;
    }
  }

  /**
   * Must be called after every statement that is not known to be read-only.
   *
   * A `PRAGMA` already takes effect when SQLite compiles it. This is also true of `EXPLAIN PRAGMA`,
   * and of a statement whose result is never read.
   *
   * @param statement - Statement that was executed, even if it failed.
   */
  afterStatement(statement: SqlStatement): void {
    const keyword = statement.tokens[skipExplain(statement.tokens)]?.keyword ?? "";
    if (SCHEMA_KEYWORDS.has(keyword)) this.#schemaDefers = null;
    if (keyword === "PRAGMA" && /foreign_keys/i.test(statement.sql)) this.#readSettings();
    if (this.#countBeforeDefinition !== null && this.#baseline !== null) {
      const { count, isComplete } = this.#findViolations();
      const revealed = Math.max(0, count - this.#countBeforeDefinition);
      this.#baseline = { count: this.#baseline.count + revealed, isComplete };
    }
    this.#countBeforeDefinition = null;
  }

  /**
   * Must be called inside a transaction, immediately before it commits.
   *
   * @throws {@link HranaError} `SQLITE_CONSTRAINT_FOREIGNKEY` if the transaction added violations.
   */
  assertCommittable(): void {
    if (!this.#isTracking) return;
    const violations = this.#findViolations();
    if (this.#baseline !== null && violations.count > this.#baseline.count) {
      throw new HranaError("SQLITE_CONSTRAINT_FOREIGNKEY", "FOREIGN KEY constraint failed");
    }
    // Without deferred constraints, later changes would not be tracked and make the number stale.
    this.#baseline = this.#canDefer() ? violations : null;
  }

  /**
   * Remembers the current state at the start of a savepoint.
   *
   * @returns A function that must be called after the savepoint has been rolled back.
   */
  checkpoint(): () => void {
    const baseline = this.#baseline;
    return () => {
      this.#baseline = baseline;
      this.#schemaDefers = null;
    };
  }

  /**
   * Must be called after a transaction has been committed or rolled back.
   *
   * @param outcome - How the transaction ended. A rollback discards what is known about the schema.
   */
  afterTransaction(outcome: "commit" | "rollback"): void {
    if (outcome === "rollback") {
      this.#schemaDefers = null;
      this.#baseline = null;
    }
    // This clears SQLite's counter of violations, as explained above.
    if (this.#isTracking) this.sql.exec("PRAGMA defer_foreign_keys = OFF");
    this.#isTracking = false;
    this.stopDeferring();
  }

  /**
   * Turns off `PRAGMA defer_foreign_keys`.
   *
   * SQLite does this at the end of every transaction. The transaction that it sees is that of
   * `workerd`, which may include later requests of other clients.
   */
  stopDeferring(): void {
    if (!this.#deferAll) return;
    this.sql.exec("PRAGMA defer_foreign_keys = OFF");
    this.#deferAll = false;
  }

  /** Enables foreign keys again. Has no effect while a transaction is open. */
  enable(): void {
    this.sql.exec("PRAGMA foreign_keys = ON");
    this.#readSettings();
  }

  /** Discards everything that is known about the database after its contents were deleted. */
  reset(): void {
    this.#schemaDefers = null;
    this.#baseline = null;
  }

  #canDefer(): boolean {
    if (!this.#enabled) return false;
    // LIKE would depend on `PRAGMA case_sensitive_like`, which a client may have changed.
    this.#schemaDefers ??=
      this.sql
        .exec(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND instr(upper(sql), 'DEFERRED') LIMIT 1",
        )
        .toArray().length > 0;
    return this.#deferAll || this.#schemaDefers;
  }

  #findViolations(): Violations {
    const count = (argument = "") =>
      this.sql.exec(`PRAGMA foreign_key_check${argument}`).toArray().length;
    try {
      return { count: count(), isComplete: true };
    } catch {
      // SQLite checks nothing at all if a single foreign key refers to columns without a unique
      // index. This must not prevent writes, one of which may be the creation of that index.
    }
    let total = 0;
    const tables = this.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND instr(upper(sql), 'REFERENCES')",
      )
      .toArray();
    for (const { name } of tables) {
      try {
        total += count(`("${name.replaceAll('"', () => '""')}")`);
      } catch {
        // This is a table with such a foreign key. SQLite rejects changes to its rows.
      }
    }
    return { count: total, isComplete: false };
  }

  #readSettings(): void {
    const isOn = (name: string) => this.sql.exec(`PRAGMA ${name}`).raw().next().value?.[0] === 1;
    const wasEnabled = this.#enabled;
    this.#enabled = isOn("foreign_keys");
    this.#deferAll = isOn("defer_foreign_keys");
    // Violations can be added without notice while foreign keys are disabled.
    if (this.#enabled !== wasEnabled) this.#baseline = null;
  }
}
