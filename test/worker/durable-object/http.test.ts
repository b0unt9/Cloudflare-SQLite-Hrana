import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HranaDurableObject } from "../../../src/worker/durable-object/hrana-durable-object";
import type { Batch, StreamRequest } from "../../../src/worker/hrana/protocol";
import { batch, clientBatch, READ_ONLY, READ_WRITE, stmt } from "../../support/hrana";
import type { HranaStub } from "../../support/web-socket";

let stub: HranaStub;

beforeEach(() => {
  stub = env.HRANA_DO.getByName(crypto.randomUUID());
});

afterEach(() => {
  vi.useRealTimers();
});

const execute = (sql: string): StreamRequest => ({ type: "execute", stmt: stmt(sql) });

async function pipeline(
  requests: StreamRequest[],
  { baton = null as string | null, auth = READ_WRITE } = {},
) {
  const result = await stub.executePipeline({ baton, requests }, auth, "hrana3");
  if (!result.ok) throw new Error(result.error.code);
  return result.response;
}

async function readCursor(request: Batch, auth = READ_WRITE) {
  const result = await stub.openCursor({ baton: null, batch: request }, auth, "hrana3");
  if (!result.ok) throw new Error(result.error.code);
  const body = await new Response(result.body).text();
  return body
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

describe("executePipeline", () => {
  it("executes all requests even if some of them fail", async () => {
    const { baton, results } = await pipeline([
      execute("CREATE TABLE t (a)"),
      execute("nonsense"),
      execute("SELECT 'é 🌍'"),
      { type: "close" },
      execute("SELECT 1"),
    ]);
    expect(baton).toBeNull();
    expect(results).toMatchObject([
      { type: "ok" },
      { type: "error", error: { code: "SQLITE_ERROR" } },
      { type: "ok", response: { result: { rows: [["é 🌍"]] } } },
      { type: "ok", response: { type: "close" } },
      { type: "error", error: { code: "STREAM_CLOSED" } },
    ]);
  });

  it("keeps stored SQL until the stream is closed and accepts every baton once", async () => {
    const stored: StreamRequest = {
      type: "execute",
      stmt: { ...stmt(""), source: { sqlId: 1 } },
    };
    const first = await pipeline([{ type: "store_sql", sqlId: 1, sql: "SELECT 42" }]);
    const second = await pipeline([stored], { baton: first.baton });
    expect(second.results).toMatchObject([{ response: { result: { rows: [[42]] } } }]);
    expect(second.baton).not.toBe(first.baton);
    await expect(pipeline([stored], { baton: first.baton })).rejects.toThrow("BATON_INVALID");
  });

  it("rejects the baton of another token", async () => {
    const { baton } = await pipeline([]);
    await expect(pipeline([], { baton, auth: READ_ONLY })).rejects.toThrow("BATON_INVALID");
  });

  it("rejects expired and evicted streams", async () => {
    const idle = await pipeline([]);
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ["Date"] });
    await expect(pipeline([], { baton: idle.baton })).rejects.toThrow("BATON_INVALID");
    vi.useRealTimers();
    const evicted = await pipeline([]);
    await evictDurableObject(stub);
    await expect(pipeline([], { baton: evicted.baton })).rejects.toThrow("BATON_INVALID");
  });

  it("rejects tokens that were revoked or shortened after the edge verified them", async () => {
    await stub.revokeToken(READ_WRITE.jti);
    await expect(pipeline([])).rejects.toThrow("AUTH_TOKEN_INACTIVE");
    await stub.updateTokenExpiry(READ_ONLY.jti, 1);
    await expect(pipeline([], { auth: READ_ONLY })).rejects.toThrow("AUTH_JWT_EXPIRED");
  });

  it("limits the size of the whole response to about 16 MB", async () => {
    const megabytes = (count: number) =>
      execute(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) SELECT hex(zeroblob(500000)) FROM n`,
      );
    const { results } = await pipeline([megabytes(10), megabytes(10), megabytes(5)]);
    expect(results).toMatchObject([
      { type: "ok" },
      { type: "error", error: { code: "RESPONSE_TOO_LARGE" } },
      { type: "ok" },
    ]);
  });

  it("fails as a whole if not even the errors fit into the response", async () => {
    const sql = `SELECT * FROM "${"x".repeat(90_000)}"`;
    const failing: StreamRequest = {
      type: "execute",
      stmt: { ...stmt(""), source: { sqlId: 1 } },
    };
    const requests = [
      { type: "store_sql", sqlId: 1, sql } as const,
      ...Array<StreamRequest>(200).fill(failing),
    ];
    await expect(pipeline(requests)).rejects.toThrow("RESPONSE_TOO_LARGE");
    expect((await pipeline([execute("SELECT 1")])).results).toMatchObject([{ type: "ok" }]);
  });

  it("limits the SQL texts that all streams store together", async () => {
    const store = (sqlId: number): StreamRequest => ({
      type: "store_sql",
      sqlId,
      sql: "x".repeat(6_000_000),
    });
    const first = await pipeline([store(1), store(2), store(3)], { auth: READ_ONLY });
    expect(first.results).toMatchObject([
      { type: "ok" },
      { type: "ok" },
      { error: { code: "STORED_SQL_TOO_LARGE" } },
    ]);
    const other = await pipeline([store(1)]);
    expect(other.results).toMatchObject([{ error: { code: "STORED_SQL_TOO_LARGE" } }]);

    const freed = await pipeline([{ type: "close_sql", sqlId: 1 }, store(3), { type: "close" }], {
      baton: first.baton,
      auth: READ_ONLY,
    });
    expect(freed.results).toMatchObject([{ type: "ok" }, { type: "ok" }, { type: "ok" }]);
    expect((await pipeline([store(1)])).results).toMatchObject([{ type: "ok" }]);
  });

  it("does not let connection settings affect other clients", async () => {
    await pipeline([execute("CREATE TABLE t (a CHECK (a > 0))")]);
    const insert = execute("INSERT INTO t VALUES (-1)");
    const first = await pipeline([execute("PRAGMA ignore_check_constraints = ON"), insert]);
    expect(first.results).toMatchObject([{ type: "ok" }, { type: "ok" }]);
    expect((await pipeline([insert])).results).toMatchObject([
      { error: { code: "SQLITE_CONSTRAINT_CHECK" } },
    ]);
  });

  it("enables foreign keys again after a migration disabled them", async () => {
    await pipeline([
      execute("CREATE TABLE p (id INTEGER PRIMARY KEY)"),
      execute("CREATE TABLE c (p_id REFERENCES p (id))"),
    ]);
    const migration = batch(
      "PRAGMA foreign_keys=off",
      ...["BEGIN DEFERRED", "INSERT INTO c VALUES (1)", "INSERT INTO p VALUES (1)", "COMMIT"],
      "PRAGMA foreign_keys=on",
    );
    const migrated = await pipeline([{ type: "batch", batch: migration }]);
    expect(migrated.results).toMatchObject([
      { response: { result: { stepErrors: [null, null, null, null, null, null] } } },
    ]);
    const { results } = await pipeline([execute("INSERT INTO c VALUES (2)")]);
    expect(results).toMatchObject([{ error: { code: "SQLITE_CONSTRAINT_FOREIGNKEY" } }]);
  });
});

describe("openCursor", () => {
  const SERIES =
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) SELECT i, '행 ' || i FROM n";

  it("streams large results", async () => {
    const [header, begin, ...rest] = await readCursor(batch(SERIES));
    expect(header).toEqual({ baton: expect.any(String), base_url: null });
    expect(begin).toMatchObject({ type: "step_begin", step: 0 });
    expect(rest).toHaveLength(20_001);
    expect(rest[19_999]).toEqual({
      type: "row",
      row: [
        { type: "integer", value: "20000" },
        { type: "text", value: "행 20000" },
      ],
    });
    expect(rest[20_000]).toMatchObject({ type: "step_end" });
  });

  it("streams the results of a transaction after it has committed", async () => {
    const types = (await readCursor(clientBatch("CREATE TABLE t (a)", "INSERT INTO t VALUES (1)")))
      .slice(1)
      .map((entry) => entry.type);
    expect(types).toEqual(Array(4).fill(["step_begin", "step_end"]).flat());
  });

  it("ends with an error if a transaction remains open", async () => {
    const entries = await readCursor(batch("BEGIN", "SELECT 1"));
    expect(entries.slice(1)).toMatchObject([
      { type: "error", error: { code: "INTERACTIVE_TX_NOT_SUPPORTED" } },
    ]);
  });

  it("reports the errors of single steps", async () => {
    const entries = await readCursor(batch("DELETE FROM t", "SELECT 1"), READ_ONLY);
    expect(entries.slice(1).map((entry) => entry.type)).toEqual([
      "step_error",
      "step_begin",
      "row",
      "step_end",
    ]);
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["is revoked", () => stub.revokeToken(READ_WRITE.jti), "AUTH_TOKEN_INACTIVE"],
    ["expires", () => stub.updateTokenExpiry(READ_WRITE.jti, 1), "AUTH_JWT_EXPIRED"],
  ])("stops before the next step if the token %s", async (_label, change, code) => {
    await pipeline([execute("CREATE TABLE t (a)")]);
    const request = { baton: null, batch: batch(SERIES, "INSERT INTO t VALUES (1)") };
    const result = await stub.openCursor(request, READ_WRITE, "hrana3");
    if (!result.ok) throw new Error(result.error.code);
    const reader = result.body.getReader();
    await reader.read();
    await change();

    const decoder = new TextDecoder();
    let rest = "";
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      rest += decoder.decode(next.value, { stream: true });
    }
    expect(JSON.parse(rest.trimEnd().split("\n").at(-1) ?? "")).toMatchObject({
      type: "error",
      error: { code },
    });
    const { results } = await pipeline([execute("SELECT count(*) FROM t")], { auth: READ_ONLY });
    expect(results).toMatchObject([{ response: { result: { rows: [[0]] } } }]);
  });

  it("releases its locks when the client cancels or stops reading", async () => {
    await pipeline([
      execute("CREATE TABLE t (a, b)"),
      execute(`INSERT INTO t ${SERIES}`),
      execute("CREATE TABLE u AS SELECT * FROM t"),
    ]);
    const open = async (table: string) => {
      const request = { baton: null, batch: batch(`SELECT * FROM ${table}`) };
      const result = await stub.openCursor(request, READ_WRITE, "hrana3");
      if (!result.ok) throw new Error(result.error.code);
      const reader = result.body.getReader();
      await reader.read();
      return reader;
    };
    const drop = async (table: string) =>
      (await pipeline([execute(`DROP TABLE ${table}`)])).results;

    const cancelled = await open("t");
    await cancelled.cancel();
    await vi.waitFor(async () => expect(await drop("t")).toMatchObject([{ type: "ok" }]));

    const abandoned = await open("u");
    expect(await drop("u")).toMatchObject([{ error: { code: "SQLITE_LOCKED" } }]);
    vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ["Date"] });
    expect(await drop("u")).toMatchObject([{ type: "ok" }]);
    vi.useRealTimers();
    await abandoned.cancel();
  });
});

describe("administration", () => {
  it("reports the database size and resets the database", async () => {
    await pipeline([
      execute("CREATE TABLE t (a)"),
      execute("INSERT INTO t VALUES (zeroblob(1000000))"),
    ]);
    const before = await stub.getDatabaseSize();
    expect(before).toBeGreaterThan(1_000_000);
    expect(await stub.resetDatabase()).toBeLessThan(before);
    const { results } = await pipeline([execute("SELECT count(*) FROM sqlite_schema")]);
    expect(results).toMatchObject([{ response: { result: { rows: [[0]] } } }]);
  });

  it("deletes all data of a removed database", async () => {
    await pipeline([execute("CREATE TABLE t (a)")]);
    await stub.destroyDatabase();
    const tables = await runInDurableObject(stub, (_instance, { storage }) =>
      storage.sql.exec("SELECT name FROM sqlite_schema").toArray(),
    );
    expect(tables).toEqual([]);
    // A request that was authenticated before the deletion must not create the storage again.
    await expect(pipeline([execute("CREATE TABLE t (a)")])).rejects.toThrow("AUTH_TOKEN_INACTIVE");
  });

  it("schedules a restoration and returns the undo bookmark", async () => {
    // Local storage does not implement point-in-time recovery, so replace the platform methods.
    const calls = await runInDurableObject(
      stub,
      async (instance: HranaDurableObject, { storage }) => {
        const getBookmarkForTime = vi.fn(async (time: number | Date) => `at-${time}`);
        const onNextSessionRestoreBookmark = vi.fn(async (bookmark: string) => `undo-${bookmark}`);
        const getCurrentBookmark = vi.fn(async () => "now");
        Object.assign(storage, {
          getBookmarkForTime,
          onNextSessionRestoreBookmark,
          getCurrentBookmark,
        });
        return [
          await instance.getCurrentBookmark(),
          await instance.prepareRestore("bookmark"),
          await instance.prepareRestore(1_800_000_000),
        ];
      },
    );
    expect(calls).toEqual(["now", "undo-bookmark", "undo-at-1800000000000"]);
  });
});
