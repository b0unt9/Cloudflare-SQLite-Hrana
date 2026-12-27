import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { HranaNamedArg, HranaValue } from "../../../src/worker/hrana/value";
import { bindParameters } from "../../../src/worker/sql/binder";
import { splitStatements } from "../../../src/worker/sql/statement";
import { expectHranaError } from "../../support/hrana-error";

const int = (value: number | bigint): HranaValue => ({ type: "integer", value: BigInt(value) });
const text = (value: string): HranaValue => ({ type: "text", value });

/** Turns `{ name: value }` into a list of named arguments. */
const named = (values: Record<string, HranaValue>): HranaNamedArg[] =>
  Object.entries(values).map(([name, value]) => ({ name, value }));

function bind(sql: string, args: HranaValue[] = [], namedArgs: HranaNamedArg[] = []) {
  const [statement] = splitStatements(sql);
  if (statement === undefined) throw new Error("Expected a statement");
  return bindParameters(statement, args, namedArgs);
}

/** Runs the bound statement in Durable Object SQLite and returns its first row. */
async function run(sql: string, args: HranaValue[] = [], namedArgs: HranaNamedArg[] = []) {
  const bound = bind(sql, args, namedArgs);
  const stub = env.HRANA_DO.getByName(crypto.randomUUID());
  return runInDurableObject(stub, (_instance, { storage }) => {
    storage.sql.exec("CREATE TABLE t (name TEXT)");
    storage.sql.exec("INSERT INTO t VALUES ('5'), ('05')");
    return [...storage.sql.exec(bound.sql, ...bound.params).raw()][0];
  });
}

describe("bindParameters", () => {
  it("shares one value between repeated parameters", () => {
    expect(bind("SELECT :a, ?, :a, ?1", [text("x")], named({ a: text("y") }))).toEqual({
      sql: "SELECT ?1, ?2, ?1, ?2",
      params: ["y", "x"],
    });
  });

  it("numbers positional parameters like SQLite", () => {
    const args = ["a", "b", "c", "d"].map(text);
    expect(bind("SELECT ?, ?3, ?, ?2", args).params).toEqual(["a", "c", "d", "b"]);
  });

  it("resolves names with and without a prefix", () => {
    const args = named({ a: text("bare"), "@b": text("at"), $c: text("dollar") });
    expect(bind("SELECT :a, @b, $c", [], args).params).toEqual(["bare", "at", "dollar"]);
  });

  it("prefers an exact name over a name without a prefix", () => {
    const args = named({ a: text("bare"), ":a": text("exact") });
    expect(bind("SELECT :a, @a", [], args).params).toEqual(["exact", "bare"]);
  });

  it("ignores parameters inside literals, identifiers and comments", () => {
    const sql = "SELECT '?', \":a\", [?1] /* ? */, ? -- :b";
    expect(bind(sql, [text("x")]).params).toEqual(["x"]);
  });

  it.each<[string, HranaValue[], Record<string, HranaValue>]>([
    ["SELECT ?", [], {}],
    ["SELECT ?, ?", [text("a")], {}],
    ["SELECT ?", [text("a"), text("b")], {}],
    ["SELECT 1", [text("a")], {}],
    ["SELECT :a", [], {}],
    ["SELECT :a", [text("a")], {}],
    ["SELECT :a", [], { a: text("a"), b: text("b") }],
    ["SELECT :a", [], { a: text("a"), ":a": text("b") }],
    ["SELECT ?0", [text("a")], {}],
    ["SELECT ?32767", [text("a")], {}],
  ])("rejects mismatched arguments for %j", async (sql, args, namedArgs) => {
    await expectHranaError(() => bind(sql, args, named(namedArgs)), "ARGS_INVALID");
  });

  it("rejects a named argument that is specified twice", async () => {
    const twice = [...named({ a: text("x") }), ...named({ a: text("y") })];
    await expectHranaError(() => bind("SELECT :a", [], twice), "ARGS_INVALID");
  });

  it.each([2n ** 53n, -(2n ** 53n), 2n ** 63n])("rejects the unsafe integer %s", async (value) => {
    await expectHranaError(() => bind("SELECT ?", [int(value)]), "INTEGER_OVERFLOW");
  });

  it("preserves the integer storage class and integer division", async () => {
    expect(await run("SELECT typeof(?), ? / ?", [int(5), int(5), int(2)])).toEqual(["integer", 2]);
    const float: HranaValue = { type: "float", value: 5 };
    expect(await run("SELECT typeof(?1), ?1 / ?2", [float, int(2)])).toEqual(["real", 2.5]);
  });

  it.each([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0])(
    "binds the integer %d exactly",
    async (value) => {
      const row = await run("SELECT CAST(? AS TEXT)", [int(value)]);
      expect(row).toEqual([String(value)]);
    },
  );

  it("compares an integer argument with a text column like SQLite does", async () => {
    // A bare CAST would have INTEGER affinity and match '05' as well.
    expect(await run("SELECT count(*) FROM t WHERE name = ?", [int(5)])).toEqual([1]);
  });

  it("does not turn a syntax error into a valid statement", async () => {
    await expect(run("SELECT name ? FROM t", [int(5)])).rejects.toThrow(/syntax error/);
    await expect(run("SELECT max ?", [int(5)])).rejects.toThrow(/syntax error/);
  });

  it("round-trips multilingual text, blobs and nulls", async () => {
    const blob: HranaValue = { type: "blob", value: new Uint8Array([9, 0, 255, 1]).subarray(1) };
    const row = await run(
      "SELECT :이름, @имя, $名前, ?, ?, hex(?), ?",
      [text("👩‍👩‍👧 🌍"), text("'; DROP TABLE t; --"), blob, { type: "null" }],
      named({
        이름: text("한국어 日本語 中文"),
        имя: text("مرحبا שלום"),
        名前: text("Привет e\u0301"),
      }),
    );
    expect(row).toEqual([
      "한국어 日本語 中文",
      "مرحبا שלום",
      "Привет e\u0301",
      "👩‍👩‍👧 🌍",
      "'; DROP TABLE t; --",
      "00FF01",
      null,
    ]);
  });
});
