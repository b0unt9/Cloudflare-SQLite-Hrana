import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { ByteBudget } from "../../../src/worker/engine/byte-budget";
import { SqlEngine } from "../../../src/worker/engine/sql-engine";
import type {
  Batch,
  BatchResult,
  SqlRequest,
  StmtResult,
} from "../../../src/worker/hrana/protocol";
import type { HranaValue } from "../../../src/worker/hrana/value";
import { batch, clientBatch, int, stmt, text, UNICODE_SAMPLES } from "../../support/hrana";
import { expectHranaError } from "../../support/hrana-error";

/** Drives an engine inside a new Durable Object. */
class Harness {
  readonly engine: SqlEngine;
  readonly storedSql = new Map<number, string>();
  client = { rw: true, supportsInfinity: false };

  constructor(readonly storage: DurableObjectStorage) {
    this.engine = new SqlEngine(storage);
  }

  handle(request: SqlRequest, budget = new ByteBudget()) {
    return this.engine.handle(request, this.client, this.storedSql, budget);
  }

  execute(sql: string, args: HranaValue[] = []): StmtResult {
    const response = this.handle({ type: "execute", stmt: stmt(sql, args) });
    if (response.type !== "execute") throw new Error("Unexpected response");
    return response.result;
  }

  batch(request: Batch, budget?: ByteBudget): BatchResult {
    const response = this.handle({ type: "batch", batch: request }, budget);
    if (response.type !== "batch") throw new Error("Unexpected response");
    return response.result;
  }

  sequence(sql: string) {
    this.handle({ type: "sequence", source: { sql } });
  }

  /** Returns the first column of a query. */
  column(sql: string) {
    return this.execute(sql).rows.map(([value]) => value);
  }
}

async function withEngine(test: (harness: Harness) => unknown): Promise<void> {
  const stub = env.HRANA_DO.getByName(crypto.randomUUID());
  await runInDurableObject(stub, async (_instance, { storage }) => {
    const harness = new Harness(storage);
    harness.sequence("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE)");
    await test(harness);
  });
}

/** Summarizes a batch result as one word per step. */
const summarize = ({ stepResults, stepErrors }: BatchResult) =>
  stepResults.map((result, i) => (result ? "ok" : (stepErrors[i]?.code ?? "skipped")));

describe("execute", () => {
  it("preserves the integer storage class and integer division", () =>
    withEngine((h) => {
      const { rows } = h.execute("SELECT typeof(?), ? / ?", [int(5), int(5), int(2)]);
      expect(rows).toEqual([["integer", 2]]);
    }));

  it("round-trips Unicode text", () =>
    withEngine((h) => {
      for (const sample of UNICODE_SAMPLES) {
        expect(h.execute("SELECT ? AS 값", [text(sample)])).toMatchObject({
          columns: ["값"],
          rows: [[sample]],
        });
      }
    }));

  it("reports affected rows and the row ID only for data modifications", () =>
    withEngine((h) => {
      const counts = (sql: string) => {
        const { affectedRowCount, lastInsertRowid } = h.execute(sql);
        return [affectedRowCount, lastInsertRowid];
      };
      expect(counts("INSERT INTO t VALUES (7, 'a'), (8, 'b')")).toEqual([2, 8n]);
      expect(counts("SELECT * FROM t")).toEqual([0, null]);
      expect(counts("CREATE TABLE u (a)")).toEqual([0, null]);
      expect(counts("WITH x AS (SELECT 1) UPDATE t SET name = name || '!'")).toEqual([2, 8n]);
      expect(counts("EXPLAIN DELETE FROM t")).toEqual([0, null]);
      expect(counts("INSERT INTO t VALUES (9223372036854775807, 'c')")).toEqual([
        1,
        2n ** 63n - 1n,
      ]);
      expect(counts("DELETE FROM t WHERE id = 7")[0]).toBe(1);
    }));

  it("does not run an extra query after statements that modify nothing", () =>
    withEngine((h) => {
      const exec = vi.spyOn(h.storage.sql, "exec");
      h.execute("SELECT 1");
      expect(exec).toHaveBeenCalledTimes(1);
    }));

  it("returns rows of a RETURNING clause, or none if they are not wanted", () =>
    withEngine((h) => {
      const sql = "INSERT INTO t (name) VALUES ('가') RETURNING id, name";
      expect(h.execute(sql)).toMatchObject({ rows: [[1, "가"]], affectedRowCount: 1 });
      const quiet = { ...stmt("SELECT * FROM t"), wantRows: false };
      expect(h.handle({ type: "execute", stmt: quiet })).toMatchObject({
        result: { columns: ["id", "name"], rows: [] },
      });
    }));

  it("extracts extended SQLite error codes", () =>
    withEngine(async (h) => {
      h.execute("INSERT INTO t VALUES (1, 'a')");
      const run = (sql: string) => () => h.execute(sql);
      await expectHranaError(run("INSERT INTO t VALUES (1, 'b')"), "SQLITE_CONSTRAINT_PRIMARYKEY");
      await expectHranaError(run("INSERT INTO t VALUES (2, 'a')"), "SQLITE_CONSTRAINT_UNIQUE");
      await expectHranaError(run("SELECT * FROM missing"), "SQLITE_ERROR");
      expect(run("SELECT * FROM missing")).toThrow(/^no such table: missing$/);
    }));

  it("requires exactly one statement", () =>
    withEngine(async (h) => {
      await expectHranaError(() => h.execute(" -- nothing"), "SQL_NO_STATEMENT");
      await expectHranaError(() => h.execute("SELECT 1; SELECT 2"), "SQL_MANY_STATEMENTS");
      expect(h.column("SELECT 1; -- 끝")).toEqual([1]);
    }));

  it("rejects transactions that would span requests", () =>
    withEngine(async (h) => {
      await expectHranaError(() => h.execute("BEGIN"), "INTERACTIVE_TX_NOT_SUPPORTED");
      await expectHranaError(() => h.execute("SAVEPOINT a"), "INTERACTIVE_TX_NOT_SUPPORTED");
      await expectHranaError(() => h.execute("COMMIT"), "SQLITE_ERROR");
      expect(h.handle({ type: "get_autocommit" })).toMatchObject({ isAutocommit: true });
    }));

  it("rejects infinite numbers only if the encoding cannot represent them", () =>
    withEngine(async (h) => {
      const insert = "INSERT INTO t (name) VALUES ('x') RETURNING 9e999";
      await expectHranaError(() => h.execute(insert), "FLOAT_NOT_FINITE");
      // The client sees an error, so the row must not have been inserted.
      expect(h.column("SELECT count(*) FROM t")).toEqual([0]);
      h.client = { rw: true, supportsInfinity: true };
      expect(h.column("SELECT -9e999")).toEqual([-Infinity]);
    }));

  it("keeps the rows that INSERT OR FAIL inserted before a conflict", () =>
    withEngine(async (h) => {
      h.execute("INSERT INTO t VALUES (2, 'b')");
      const sql = "INSERT OR FAIL INTO t VALUES (1, 'a'), (2, 'x'), (3, 'c')";
      await expectHranaError(() => h.execute(sql), "SQLITE_CONSTRAINT_PRIMARYKEY");
      expect(h.column("SELECT id FROM t")).toEqual([1, 2]);
    }));

  it("limits the response size and undoes the statement", () =>
    withEngine(async (h) => {
      const run = (sql: string) => () =>
        h.handle({ type: "execute", stmt: stmt(sql) }, new ByteBudget(1000));
      await expectHranaError(run("SELECT printf('%2000d', 1)"), "RESPONSE_TOO_LARGE");
      await expectHranaError(
        run("INSERT INTO t (name) VALUES (printf('%2000d', 1)) RETURNING name"),
        "RESPONSE_TOO_LARGE",
      );
      expect(h.column("SELECT count(*) FROM t")).toEqual([0]);
      // The aborted query must not leave its table locked.
      h.execute("DROP TABLE t");
    }));

  it("does not support describe", () =>
    withEngine((h) =>
      expectHranaError(
        () => h.handle({ type: "describe", source: { sql: "SELECT 1" } }),
        "DESCRIBE_NOT_SUPPORTED",
      ),
    ));

  it("executes stored SQL", () =>
    withEngine(async (h) => {
      const stored = { ...stmt(""), source: { sqlId: 5 } };
      const run = () => h.handle({ type: "execute", stmt: stored });
      await expectHranaError(run, "STORED_SQL_NOT_FOUND");
      h.handle({ type: "store_sql", sqlId: 5, sql: "SELECT 'メモ'" });
      expect(run()).toMatchObject({ result: { rows: [["メモ"]] } });
      await expectHranaError(
        () => h.handle({ type: "store_sql", sqlId: 5, sql: "SELECT 2" }),
        "PROTOCOL_ERROR",
      );
      h.handle({ type: "close_sql", sqlId: 5 });
      await expectHranaError(run, "STORED_SQL_NOT_FOUND");
    }));
});

describe("read-only clients", () => {
  it("may read, also inside a transaction, but not write", () =>
    withEngine(async (h) => {
      h.execute("INSERT INTO t VALUES (1, 'a')");
      h.client = { rw: false, supportsInfinity: false };
      expect(summarize(h.batch(clientBatch("SELECT * FROM t")))).toEqual([
        "ok",
        "ok",
        "ok",
        "skipped",
      ]);
      await expectHranaError(() => h.execute("DELETE FROM t"), "SQLITE_READONLY");
      await expectHranaError(() => h.sequence("SELECT 1; DELETE FROM t"), "SQLITE_READONLY");
      expect(summarize(h.batch(clientBatch("DELETE FROM t")))[1]).toBe("SQLITE_READONLY");
      expect(h.column("SELECT count(*) FROM t")).toEqual([1]);
    }));
});

describe("batch", () => {
  it("evaluates conditions", () =>
    withEngine((h) => {
      const ok = { type: "ok", step: 0 } as const;
      const error = { type: "error", step: 1 } as const;
      const result = h.batch(
        batch(
          "SELECT 1",
          "SELECT * FROM missing",
          ["SELECT 2", { type: "and", conds: [ok, error] }],
          ["SELECT 3", { type: "not", cond: ok }],
          ["SELECT 4", { type: "or", conds: [{ type: "ok", step: 3 }, { type: "is_autocommit" }] }],
          ["SELECT 5", { type: "error", step: 3 }],
          ["SELECT 6", { type: "ok", step: 99 }],
        ),
      );
      expect(summarize(result)).toEqual([
        "ok",
        "SQLITE_ERROR",
        "ok",
        "skipped",
        "ok",
        "skipped",
        "skipped",
      ]);
    }));

  it("commits a transaction", () =>
    withEngine((h) => {
      const result = h.batch(
        clientBatch("INSERT INTO t VALUES (1, 'a')", "INSERT INTO t VALUES (2, 'b')"),
      );
      expect(summarize(result)).toEqual(["ok", "ok", "ok", "ok", "skipped"]);
      expect(h.column("SELECT id FROM t")).toEqual([1, 2]);
    }));

  it("rolls a transaction back after an error", () =>
    withEngine((h) => {
      const result = h.batch(
        clientBatch("INSERT INTO t VALUES (1, 'a')", "INSERT INTO t VALUES (1, 'b')", "SELECT 1"),
      );
      expect(summarize(result)).toEqual([
        "ok",
        "ok",
        "SQLITE_CONSTRAINT_PRIMARYKEY",
        "skipped",
        "skipped",
        "ok",
      ]);
      expect(h.column("SELECT count(*) FROM t")).toEqual([0]);
    }));

  it("evaluates is_autocommit inside and outside of a transaction", () =>
    withEngine((h) => {
      const condition = { type: "is_autocommit" } as const;
      const result = h.batch(
        batch(["SELECT 1", condition], "BEGIN", ["SELECT 2", condition], "COMMIT", [
          "SELECT 3",
          condition,
        ]),
      );
      expect(summarize(result)).toEqual(["ok", "ok", "skipped", "ok", "ok"]);
    }));

  it("rolls back an unclosed transaction without revealing its results", () =>
    withEngine(async (h) => {
      const request = batch(
        "INSERT INTO t VALUES (1, 'kept')",
        "BEGIN",
        "INSERT INTO t VALUES (2, 'x')",
      );
      await expectHranaError(() => h.batch(request), "INTERACTIVE_TX_NOT_SUPPORTED");
      expect(h.column("SELECT name FROM t")).toEqual(["kept"]);

      const context = { ...h.client, getStoredSql: () => undefined };
      const entries: string[] = [];
      const cursor = h.engine.runBatch(batch("SELECT 1", "BEGIN", "SELECT 2"), context, null);
      expect(() => {
        for (const entry of cursor) entries.push(entry.type);
      }).toThrow(/rolled back/);
      expect(entries).toEqual(["step_begin", "row", "step_end"]);
    }));

  it("emulates nested savepoints", () =>
    withEngine((h) => {
      const result = h.batch(
        batch(
          "BEGIN",
          "INSERT INTO t VALUES (1, 'a')",
          "SAVEPOINT 외부",
          "INSERT INTO t VALUES (2, 'b')",
          "SAVEPOINT inner_",
          "INSERT INTO t VALUES (3, 'c')",
          "ROLLBACK TO INNER_",
          "INSERT INTO t VALUES (4, 'd')",
          "RELEASE 외부",
          "SAVEPOINT x",
          "DELETE FROM t",
          "ROLLBACK TO x",
          "RELEASE x",
          "COMMIT",
        ),
      );
      expect(new Set(summarize(result))).toEqual(new Set(["ok"]));
      expect(h.column("SELECT id FROM t")).toEqual([1, 2, 4]);
    }));

  it("undoes everything inside an outer savepoint", () =>
    withEngine((h) => {
      h.batch(
        batch(
          "SAVEPOINT a",
          "INSERT INTO t VALUES (1, 'a')",
          "SAVEPOINT b",
          "INSERT INTO t VALUES (2, 'b')",
          "SAVEPOINT a",
          "INSERT INTO t VALUES (3, 'c')",
          "ROLLBACK TO b",
          "ROLLBACK TO a",
          "INSERT INTO t VALUES (9, 'z')",
          "RELEASE a",
        ),
      );
      expect(h.column("SELECT id FROM t")).toEqual([9]);
      h.batch(batch("BEGIN", "SAVEPOINT a", "DELETE FROM t", "ROLLBACK"));
      h.batch(batch("BEGIN", "SAVEPOINT a", "INSERT INTO t VALUES (10, 'y')", "COMMIT"));
      expect(h.column("SELECT id FROM t")).toEqual([9, 10]);
    }));

  it("reports misplaced transaction control like SQLite", () =>
    withEngine((h) => {
      const result = h.batch(
        batch("COMMIT", "ROLLBACK", "RELEASE a", "BEGIN", "BEGIN", "ROLLBACK TO a", "COMMIT"),
      );
      expect(result.stepErrors.map((error) => error?.message)).toEqual([
        "cannot commit - no transaction is active",
        "cannot rollback - no transaction is active",
        "no such savepoint: A",
        undefined,
        "cannot start a transaction within a transaction",
        "no such savepoint: A",
        undefined,
      ]);
    }));

  it("limits the nesting of savepoints", () =>
    withEngine((h) => {
      const depth = 100;
      const result = h.batch(
        batch(
          ...Array.from({ length: depth + 1 }, (_, i) => `SAVEPOINT s${i}`),
          "INSERT INTO t VALUES (1, 'deep')",
          "COMMIT",
        ),
      );
      expect(summarize(result).slice(depth - 1)).toEqual(["ok", "SQLITE_ERROR", "ok", "ok"]);
      expect(h.column("SELECT name FROM t")).toEqual(["deep"]);
    }));

  it("gives a failed step's share of the response budget back", () =>
    withEngine((h) => {
      const steps = batch(
        "SELECT printf('%900d', 1) UNION ALL SELECT printf('%901d', 1)",
        "SELECT 'x'",
      );
      expect(summarize(h.batch(steps, new ByteBudget(1000)))).toEqual(["RESPONSE_TOO_LARGE", "ok"]);
      const inTransaction = batch("BEGIN", ...steps.steps.map(sqlOf), "COMMIT");
      expect(summarize(h.batch(inTransaction, new ByteBudget(1000)))).toEqual([
        "ok",
        "RESPONSE_TOO_LARGE",
        "ok",
        "ok",
      ]);
    }));
});

describe("response budget", () => {
  /** Creates a batch that executes a stored SQL text many times, which takes few bytes to request. */
  const repeat = (sqlId: number, count: number): Batch => ({
    steps: Array.from({ length: count }, () => ({
      condition: null,
      stmt: { ...stmt(""), source: { sqlId } },
    })),
  });

  it("counts column names", () =>
    withEngine((h) => {
      h.storedSql.set(1, `SELECT 1 AS "${"열".repeat(3_000)}"`);
      const outcomes = summarize(h.batch(repeat(1, 50), new ByteBudget(100_000)));
      expect(new Set(outcomes)).toEqual(new Set(["ok", "RESPONSE_TOO_LARGE"]));
      expect(outcomes.filter((outcome) => outcome === "ok").length).toBeLessThanOrEqual(11);
    }));

  it("fails a batch whose errors do not fit, also inside a transaction and a cursor", () =>
    withEngine(async (h) => {
      h.storedSql.set(1, `SELECT * FROM "${"x".repeat(9_000)}"`);
      const budget = new ByteBudget(100_000);
      await expectHranaError(() => h.batch(repeat(1, 50), budget), "RESPONSE_TOO_LARGE");
      // The results of the failed batch are dropped, so later requests may use the space.
      expect(summarize(h.batch(repeat(1, 5), budget))).toEqual(Array(5).fill("SQLITE_ERROR"));

      const [begin, insert] = batch("BEGIN", "INSERT INTO t VALUES (1, 'a')").steps;
      if (begin === undefined || insert === undefined) throw new Error("Expected two steps");
      const steps = [begin, insert, ...repeat(1, 2_000).steps, ...batch("COMMIT").steps];
      const context = { ...h.client, getStoredSql: (sqlId: number) => h.storedSql.get(sqlId) };
      await expectHranaError(
        () => [...h.engine.runBatch({ steps }, context, null)],
        "RESPONSE_TOO_LARGE",
      );
      expect(h.column("SELECT count(*) FROM t")).toEqual([0]);
    }));

  it("counts the characters that JSON has to escape", () =>
    withEngine(async (h) => {
      const run = (character: number) => () =>
        h.handle(
          {
            type: "execute",
            stmt: stmt(`SELECT replace(hex(zeroblob(500)), '0', char(${character})) AS a`),
          },
          new ByteBudget(3_000),
        );
      expect(run(0x61)).not.toThrow();
      expect(run(0x22)).not.toThrow();
      await expectHranaError(run(0x01), "RESPONSE_TOO_LARGE");
    }));

  it("applies to each write of a cursor separately", () =>
    withEngine((h) => {
      const insert = "INSERT INTO t (name) VALUES (hex(randomblob(900000))) RETURNING name";
      const context = { ...h.client, getStoredSql: () => undefined };
      const entries = h.engine.runBatch(batch(...Array(12).fill(insert)), context, null);
      let errors = 0;
      for (const { type } of entries) if (type === "step_error") errors++;
      expect(errors).toBe(0);
    }));
});

const sqlOf = ({ stmt: { source } }: Batch["steps"][number]) => ("sql" in source ? source.sql : "");

describe("sequence", () => {
  it("runs a migration script", () =>
    withEngine((h) => {
      h.sequence(`
        BEGIN;
        CREATE TABLE "사용자" (이름 TEXT); -- таблица; 用户
        CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO "사용자" VALUES (new.name); SELECT 1; END;
        INSERT INTO t VALUES (1, '세미;콜론');
        SELECT * FROM t;
        DROP TABLE IF EXISTS absent;
        COMMIT;
      `);
      expect(h.column('SELECT 이름 FROM "사용자"')).toEqual(["세미;콜론"]);
    }));

  it("runs long scripts, whose results do not count towards the response size", () =>
    withEngine((h) => {
      // Many short statements, whose tokens together would exceed the memory of a Durable Object.
      const count = 250_000;
      const inserts = "INSERT INTO t DEFAULT VALUES;".repeat(5);
      h.sequence(`BEGIN; ${"SELECT 1;".repeat(count)} ${inserts} COMMIT; ${inserts}`);
      expect(h.column("SELECT count(*) FROM t")).toEqual([10]);
    }));

  it("keeps earlier statements after an error, but not those of an open transaction", () =>
    withEngine(async (h) => {
      const run = (sql: string) => () => h.sequence(sql);
      await expectHranaError(run("INSERT INTO t VALUES (1, 'a'); nonsense"), "SQLITE_ERROR");
      await expectHranaError(
        run("BEGIN; SAVEPOINT s; INSERT INTO t VALUES (2, 'b'); nonsense; COMMIT"),
        "SQLITE_ERROR",
      );
      await expectHranaError(
        run("BEGIN; INSERT INTO t VALUES (3, 'c')"),
        "INTERACTIVE_TX_NOT_SUPPORTED",
      );
      expect(h.column("SELECT id FROM t")).toEqual([1]);
    }));
});

describe("cursors", () => {
  it("reads queries lazily and releases their locks", () =>
    withEngine((h) => {
      h.execute(
        "INSERT INTO t WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) SELECT i, i FROM n",
      );
      const context = { ...h.client, getStoredSql: () => undefined };
      const cursor = h.engine.runBatch(batch("SELECT * FROM t"), context, null);
      cursor.next();
      expect(cursor.next().value).toEqual({ type: "row", row: [1, "1"] });
      expect(() => h.execute("DROP TABLE t")).toThrow(/locked/);
      cursor.return();
      h.execute("DROP TABLE t");
    }));
});

describe("foreign keys", () => {
  const schema = `
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (parent_id REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TABLE strict_child (parent_id REFERENCES parent (id));
  `;

  it("reports deferred violations at commit instead of resetting the Durable Object", () =>
    withEngine(async (h) => {
      h.sequence(schema);
      const insert = "INSERT INTO child VALUES (1)";
      await expectHranaError(() => h.execute(insert), "SQLITE_CONSTRAINT_FOREIGNKEY");
      expect(summarize(h.batch(clientBatch(insert)))).toEqual([
        "ok",
        "ok",
        "SQLITE_CONSTRAINT_FOREIGNKEY",
        "ok",
      ]);
      const savepoint = batch("SAVEPOINT a", insert, "RELEASE a", "ROLLBACK");
      expect(summarize(h.batch(savepoint))[2]).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
      // This fails if workerd still sees a violation when it commits.
      await h.storage.sync();
      expect(h.column("SELECT count(*) FROM child")).toEqual([0]);
    }));

  it("accepts violations that are resolved before the commit", () =>
    withEngine(async (h) => {
      h.sequence(schema);
      const resolved = clientBatch("INSERT INTO child VALUES (1)", "INSERT INTO parent VALUES (1)");
      expect(summarize(h.batch(resolved)).slice(0, 4)).toEqual(["ok", "ok", "ok", "ok"]);
      await h.storage.sync();
    }));

  it("applies PRAGMA defer_foreign_keys to a single transaction", () =>
    withEngine(async (h) => {
      h.sequence(schema);
      const insert = "INSERT INTO strict_child VALUES (1)";
      const deferred = "PRAGMA defer_foreign_keys = ON";
      const parent = "INSERT INTO parent VALUES (1)";
      expect(summarize(h.batch(clientBatch(deferred, insert, parent)))[4]).toBe("ok");
      expect(summarize(h.batch(clientBatch("DELETE FROM parent")))[1]).toBe(
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      expect(summarize(h.batch(clientBatch(deferred, "DELETE FROM parent")))[3]).toBe(
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      await h.storage.sync();
      expect(h.column("SELECT count(*) FROM parent")).toEqual([1]);
    }));

  it("tolerates violations that existed before", () =>
    withEngine(async (h) => {
      h.sequence(schema);
      await h.storage.sync();
      h.execute("PRAGMA foreign_keys = OFF");
      h.execute("INSERT INTO child VALUES (404)");
      expect(h.engine.needsForeignKeyReset).toBe(true);
      await h.engine.resetForeignKeys();
      expect(h.engine.needsForeignKeyReset).toBe(false);

      h.execute("INSERT INTO t VALUES (1, 'a')");
      await expectHranaError(
        () => h.execute("INSERT INTO child VALUES (405)"),
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      await h.storage.sync();
      expect(h.column("SELECT * FROM child")).toEqual([404]);
    }));

  /** Creates a violation that the monitor must tolerate, but must not mistake for a new one. */
  async function insertOrphan(h: Harness) {
    await h.storage.sync();
    h.execute("PRAGMA foreign_keys = OFF");
    h.execute("INSERT INTO child VALUES (404)");
    await h.engine.resetForeignKeys();
  }

  // In all of these cases, SQLite counts a violation although none was added. Without clearing its
  // counter, workerd resets the Durable Object when it commits, and sync() fails.
  it.each<[string, (h: Harness) => unknown, string[], unknown[]]>([
    [
      "a parent table is replaced",
      (h) => h.sequence("INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1)"),
      [
        "CREATE TABLE parent_new (id INTEGER PRIMARY KEY, 메모)",
        "INSERT INTO parent_new (id) SELECT id FROM parent",
        "DROP TABLE parent",
        "ALTER TABLE parent_new RENAME TO parent",
      ],
      [1],
    ],
    ["a violation is updated", insertOrphan, ["UPDATE child SET parent_id = 405"], [405]],
    [
      "a violation is replaced by another one",
      insertOrphan,
      ["DELETE FROM child", "INSERT INTO child VALUES (9)"],
      [9],
    ],
    [
      "deferral is enabled after the violation",
      () => {},
      [
        "INSERT INTO child VALUES (5)",
        "PRAGMA defer_foreign_keys = ON",
        "INSERT INTO parent VALUES (5)",
      ],
      [5],
    ],
  ])("survives the commit if %s", (_label, setUp, statements, expected) =>
    withEngine(async (h) => {
      h.sequence(schema);
      await setUp(h);
      expect(summarize(h.batch(clientBatch(...statements))).at(-2)).toBe("ok");
      await h.storage.sync();
      expect(h.column("SELECT * FROM child")).toEqual(expected);
    }),
  );

  it("survives the commit if the violating column is dropped", () =>
    withEngine(async (h) => {
      h.sequence(
        "CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id, parent_id REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)",
      );
      const statements = [
        "INSERT INTO child VALUES (1, 5)",
        "ALTER TABLE child DROP COLUMN parent_id",
      ];
      expect(summarize(h.batch(clientBatch(...statements))).at(-2)).toBe("ok");
      await h.storage.sync();
      expect(h.column("SELECT * FROM child")).toEqual([1]);
    }));

  it("detects a violation even if deferral is switched after it", () =>
    withEngine(async (h) => {
      h.sequence(schema);
      for (const value of ["ON", "OFF"]) {
        const result = h.batch(
          clientBatch("INSERT INTO child VALUES (5)", `PRAGMA defer_foreign_keys = ${value}`),
        );
        expect(summarize(result)[3]).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
      }
      await h.storage.sync();
      expect(h.column("SELECT count(*) FROM child")).toEqual([0]);
    }));

  it("finds deferred constraints regardless of PRAGMA case_sensitive_like", () =>
    withEngine(async (h) => {
      h.execute("PRAGMA case_sensitive_like = ON");
      h.sequence(schema.toLowerCase());
      await expectHranaError(
        () => h.execute("INSERT INTO child VALUES (1)"),
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      await h.storage.sync();
    }));

  it("does not block writes while a foreign key lacks its unique index", () =>
    withEngine(async (h) => {
      h.sequence(`
        CREATE TABLE parent (id INTEGER, name TEXT);
        CREATE TABLE "chi""ld" (parent_id REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TABLE good_parent (id INTEGER PRIMARY KEY);
        CREATE TABLE good_child (parent_id REFERENCES good_parent DEFERRABLE INITIALLY DEFERRED);
        INSERT INTO t VALUES (1, 'a');
      `);
      const orphan = "INSERT INTO good_child VALUES (1)";
      await expectHranaError(() => h.execute(orphan), "SQLITE_CONSTRAINT_FOREIGNKEY");

      // The index reveals a violation that already existed, which must not prevent its creation.
      await h.storage.sync();
      h.execute("PRAGMA foreign_keys = OFF");
      h.execute('INSERT INTO "chi""ld" VALUES (404)');
      await h.engine.resetForeignKeys();
      h.execute("CREATE UNIQUE INDEX parent_id ON parent (id)");
      await expectHranaError(
        () => h.execute('INSERT INTO "chi""ld" VALUES (405)'),
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
      h.sequence('INSERT INTO parent VALUES (2, \'b\'); INSERT INTO "chi""ld" VALUES (2)');
      await h.storage.sync();
      expect(h.column('SELECT * FROM "chi""ld"')).toEqual([404, 2]);
    }));

  it.each([
    "PRAGMA foreign_keys = OFF",
    "EXPLAIN PRAGMA foreign_keys = OFF",
    "/* c */ explain query plan pragma main.[foreign_keys](0)",
  ])("notices that %j disables them, even if its result is not read", (sql) =>
    withEngine(async (h) => {
      h.sequence(schema);
      await h.storage.sync();
      const context = { ...h.client, getStoredSql: () => undefined };
      const cursor = h.engine.runBatch(batch(sql), context, null);
      cursor.next();
      cursor.return();
      expect(h.engine.needsForeignKeyReset).toBe(true);
      await h.engine.resetForeignKeys();
      await expectHranaError(
        () => h.execute("INSERT INTO strict_child VALUES (1)"),
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      );
    }),
  );

  it("does not check databases without deferred constraints", () =>
    withEngine((h) => {
      const exec = vi.spyOn(h.storage.sql, "exec");
      h.batch(clientBatch("INSERT INTO t VALUES (1, 'a')"));
      expect(exec.mock.calls.filter(([sql]) => sql.includes("foreign_key_check"))).toEqual([]);
    }));
});

describe("connection settings", () => {
  it.each([
    "ignore_check_constraints",
    "legacy_alter_table",
    "recursive_triggers",
    "reverse_unordered_selects",
  ])("limits %s to one request", (name) =>
    withEngine((h) => {
      for (const prefix of ["", "EXPLAIN "]) {
        h.execute(`${prefix}PRAGMA ${name} = ON`);
        expect(h.column(`PRAGMA ${name}`)).toEqual([1]);
        h.engine.resetSettings();
        expect(h.column(`PRAGMA ${name}`)).toEqual([0]);
      }
    }),
  );

  it("limits defer_foreign_keys to one request", () =>
    withEngine((h) => {
      h.execute("PRAGMA defer_foreign_keys = ON");
      h.engine.resetSettings();
      expect(h.column("PRAGMA defer_foreign_keys")).toEqual([0]);
    }));

  it("resets case_sensitive_like as soon as no cursor is open", () =>
    withEngine((h) => {
      const matches = () => h.column("SELECT 'a' LIKE 'A'");
      h.execute("PRAGMA case_sensitive_like = ON");
      expect(matches()).toEqual([0]);
      const context = { ...h.client, getStoredSql: () => undefined };
      const cursor = h.engine.runBatch(batch("VALUES (1), (2), (3)"), context, null);
      cursor.next();
      h.engine.resetSettings();
      cursor.return();
      h.engine.resetSettings();
      expect(matches()).toEqual([1]);
    }));
});
