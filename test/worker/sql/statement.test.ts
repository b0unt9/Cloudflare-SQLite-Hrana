import { describe, expect, it } from "vitest";
import { splitStatements } from "../../../src/worker/sql/statement";
import { parseTransactionCommand } from "../../../src/worker/sql/transaction";
import { expectHranaError } from "../../support/hrana-error";

const split = (sql: string) => [...splitStatements(sql)].map(({ sql: text }) => text);

describe("splitStatements", () => {
  it.each<[string, string[]]>([
    ["", []],
    [" ;; /* a */ ; -- b", []],
    ["SELECT 1; -- done", ["SELECT 1"]],
    ["/* a */ SELECT 1 /* b */ ; SELECT 2", ["SELECT 1 /* b */ ", "SELECT 2"]],
    [
      "SELECT 'a;b', \"c;d\", `e;f`, [g;h]; SELECT 2",
      ["SELECT 'a;b', \"c;d\", `e;f`, [g;h]", "SELECT 2"],
    ],
    [
      "SELECT '한국어; 🌍' -- ;\n; SELECT 'שלום;'",
      ["SELECT '한국어; 🌍' -- ;\n", "SELECT 'שלום;'"],
    ],
    ["SELECT $a(b;c); SELECT 2", ["SELECT $a(b;c)", "SELECT 2"]],
  ])("splits %j", (sql, expected) => {
    expect(split(sql)).toEqual(expected);
  });

  it.each([
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT CASE WHEN 1 THEN 2 END; DELETE FROM t; END",
    "CREATE TEMP TRIGGER begin AFTER INSERT ON t WHEN 1 BEGIN SELECT 1; END",
    "EXPLAIN QUERY PLAN CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; /* c */ END",
  ])("keeps the trigger body together in %j", (trigger) => {
    expect(split(`${trigger}; SELECT 1`)).toEqual([trigger, "SELECT 1"]);
  });

  it("reports token offsets relative to the statement", () => {
    const [, second] = splitStatements("SELECT 1;  SELECT :a");
    const variable = second?.tokens.find((token) => token.kind === "variable");
    expect(second?.sql.slice(variable?.start)).toBe(":a");
  });

  it("reads statements on demand", () => {
    const statements = splitStatements(`SELECT 1; SELECT '${"x".repeat(100_000)}'; SELECT 3`);
    expect(statements.next().value?.sql).toBe("SELECT 1");
    expect(() => statements.next()).toThrow(/too long/);
  });

  it("limits the length of a statement, but not that of a script or of comments before it", () => {
    const longest = `SELECT '${"x".repeat(99_991)}'`;
    expect(split(`/* ${longest} */ ${longest}; ${longest}`)).toEqual([longest, longest]);
    expect(() => split(`${longest} `)).toThrow(/too long/);
    expect(() => split("(".repeat(5_000_000))).toThrow(/too long/);
  });

  it("rejects NUL characters, at which SQLite would stop reading", async () => {
    await expectHranaError(() => split("SELECT 1\0; DELETE FROM t"), "SQL_PARSE_ERROR");
  });
});

const parse = (sql: string) => {
  const [statement] = splitStatements(sql);
  if (statement === undefined) throw new Error("Expected a statement");
  return parseTransactionCommand(statement);
};

describe("parseTransactionCommand", () => {
  it.each<[string, ReturnType<typeof parse>]>([
    ["BEGIN", { type: "begin" }],
    ["begin /* c */ immediate transaction", { type: "begin" }],
    ["COMMIT TRANSACTION", { type: "commit" }],
    ["END", { type: "commit" }],
    ["ROLLBACK", { type: "rollback" }],
    ["ROLLBACK TRANSACTION", { type: "rollback" }],
    ["ROLLBACK TRANSACTION name", { type: "rollback" }],
    ["ROLLBACK TO a", { type: "rollback_to", name: "A" }],
    ["ROLLBACK TRANSACTION TO SAVEPOINT a", { type: "rollback_to", name: "A" }],
    ["SAVEPOINT 저장점", { type: "savepoint", name: "저장점" }],
    ['SAVEPOINT "a ""b"', { type: "savepoint", name: 'A "B' }],
    ["RELEASE a", { type: "release", name: "A" }],
    ["RELEASE SAVEPOINT [a]", { type: "release", name: "A" }],
    ["SELECT 1", null],
    ["EXPLAIN BEGIN", null],
    ['"BEGIN"', null],
  ])("parses %j", (sql, expected) => {
    expect(parse(sql)).toEqual(expected);
  });

  it.each(["BEGIN SELECT 1", "COMMIT 5", "ROLLBACK TO", "ROLLBACK a", "SAVEPOINT", "RELEASE a b"])(
    "rejects the malformed statement %j",
    async (sql) => {
      await expectHranaError(() => parse(sql), "SQL_PARSE_ERROR");
    },
  );
});
