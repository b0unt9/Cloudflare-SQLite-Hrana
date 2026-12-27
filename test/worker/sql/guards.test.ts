import { describe, expect, it } from "vitest";
import { isReadOnlyStatement } from "../../../src/worker/sql/read-only";
import { assertNoRollbackConflict } from "../../../src/worker/sql/rollback-guard";
import { splitStatements } from "../../../src/worker/sql/statement";
import { expectHranaError } from "../../support/hrana-error";

const isReadOnly = (sql: string) => [...splitStatements(sql)].every(isReadOnlyStatement);

describe("isReadOnlyStatement", () => {
  it.each([
    "SELECT * FROM t",
    "/* DELETE */ select replace(name, 'a', 'b') FROM t -- DROP",
    "SELECT 'DELETE FROM t; 🌍', \"DROP\" FROM [표]",
    "VALUES (1), (2)",
    "WITH a AS (SELECT 1), b(x) AS NOT MATERIALIZED (SELECT 2) SELECT * FROM a, b",
    "WITH RECURSIVE 数 AS (SELECT 1) SELECT * FROM 数",
    "EXPLAIN SELECT 1",
    "EXPLAIN QUERY PLAN WITH a AS (SELECT 1) SELECT * FROM a",
    "PRAGMA table_list",
    "PRAGMA main.table_info(t)",
    "PRAGMA index_list('таблица')",
    "PRAGMA schema_version",
    "SELECT * FROM pragma_table_info('t')",
    "SELECT * FROM pragma_function_list",
  ])("allows %j", (sql) => {
    expect(isReadOnly(sql)).toBe(true);
  });

  it.each([
    "INSERT INTO t VALUES (1)",
    "REPLACE INTO t VALUES (1)",
    "SELECT 1; DELETE FROM t",
    "WITH a AS (SELECT 1) DELETE FROM t",
    "WITH a AS (SELECT ')') INSERT INTO t SELECT * FROM a",
    "WITH a AS (SELECT 1) /* SELECT */ UPDATE t SET a = 1",
    "WITH a AS (SELECT 1) REPLACE INTO t SELECT * FROM a",
    "WITH a AS (SELECT 1",
    "EXPLAIN DELETE FROM t",
    "EXPLAIN EXPLAIN SELECT 1",
    "EXPLAIN QUERY PLAN INSERT INTO t VALUES (1)",
    "CREATE TABLE u (a)",
    "ANALYZE",
    "REINDEX",
    "VACUUM",
    "BEGIN",
    "ATTACH 'x' AS y",
    "PRAGMA optimize",
    "PRAGMA table_info = t",
    "PRAGMA schema_version = 1",
    "PRAGMA schema_version(1)",
    "PRAGMA page_size(512)",
    "PRAGMA foreign_keys",
    "EXPLAIN PRAGMA foreign_keys = OFF",
    "EXPLAIN QUERY PLAN PRAGMA ignore_check_constraints(1)",
    "SELECT * FROM pragma_optimize",
    'SELECT * FROM "PRAGMA_Optimize"',
    "SELECT * FROM 'pragma_optimize'",
    "SELECT * FROM main.[pragma_optimize]",
    "SELECT 1 WHERE 1 IN pragma_optimize",
    "SELECT \"load_extension\"('x')",
    "SELECT 'open",
    "SELECT \v1",
    "\uFEFFSELECT 1",
    "(SELECT 1)",
    "ſELECT 1",
    "СELECT 1",
  ])("denies %j", (sql) => {
    expect(isReadOnly(sql)).toBe(false);
  });
});

describe("assertNoRollbackConflict", () => {
  const check = (sql: string) => [...splitStatements(sql)].forEach(assertNoRollbackConflict);

  it.each([
    "INSERT OR ROLLBACK INTO t VALUES (1)",
    "update or /* c */ rollback t SET a = 1",
    "WITH a AS (SELECT 1) INSERT OR ROLLBACK INTO t SELECT * FROM a",
    "CREATE TABLE u (a UNIQUE ON CONFLICT ROLLBACK)",
    "CREATE TRIGGER g BEFORE DELETE ON t BEGIN SELECT RAISE ( ROLLBACK , '금지'); END",
  ])("rejects %j", async (sql) => {
    await expectHranaError(() => check(sql), "ROLLBACK_CONFLICT_NOT_SUPPORTED");
  });

  it.each([
    "INSERT OR ABORT INTO t VALUES (1)",
    "INSERT OR REPLACE INTO t VALUES ('OR ROLLBACK')",
    "UPDATE OR IGNORE t SET a = 1 -- OR ROLLBACK",
    "UPDATE OR FAIL t SET a = 1",
    "SELECT a OR rollback FROM t",
    "ROLLBACK",
  ])("accepts %j", (sql) => {
    expect(() => check(sql)).not.toThrow();
  });
});
