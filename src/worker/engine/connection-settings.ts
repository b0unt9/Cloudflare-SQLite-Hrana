import type { SqlStatement } from "../sql/statement";

/**
 * Settings that a client can change with a `PRAGMA`. All of them are off by default.
 *
 * Foreign key settings are missing here because {@link ForeignKeyMonitor} takes care of them.
 */
const SETTINGS = [
  "case_sensitive_like",
  "ignore_check_constraints",
  "legacy_alter_table",
  "recursive_triggers",
  "reverse_unordered_selects",
];

/**
 * Limits the effect of connection settings to the request that changes them.
 *
 * A Durable Object has a single SQLite connection for all clients. Without this class, one client
 * could, for example, turn off `CHECK` constraints for all others.
 */
export class ConnectionSettings {
  readonly #changed = new Set<string>();

  /**
   * Assumes that all settings have their defaults.
   *
   * @param sql - SQLite connection of the database.
   */
  constructor(private readonly sql: SqlStorage) {}

  /**
   * Must be called after every `PRAGMA` and `EXPLAIN PRAGMA`, both of which can change settings.
   *
   * @param statement - Statement that was executed.
   */
  afterStatement(statement: SqlStatement): void {
    const text = statement.sql.toLowerCase();
    for (const name of SETTINGS) {
      if (text.includes(name)) this.#changed.add(name);
    }
  }

  /** Restores the default of every setting that may have changed. */
  reset(): void {
    for (const name of this.#changed) {
      this.sql.exec(`PRAGMA ${name} = OFF`);
      // SQLite silently ignores this one while any cursor is open. Try again after the next request.
      if (name === "case_sensitive_like" && !this.#ignoresCase()) continue;
      this.#changed.delete(name);
    }
  }

  #ignoresCase(): boolean {
    return this.sql.exec("SELECT 'a' LIKE 'A'").raw().next().value?.[0] === 1;
  }
}
