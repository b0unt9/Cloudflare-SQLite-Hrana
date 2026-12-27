import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { epochSeconds } from "../../../src/worker/auth/hrana-jwt";
import { ClientMsgSchema, ServerMsgSchema } from "../../../src/worker/generated/hrana/ws_pb";
import { MAX_REQUEST_BYTES } from "../../../src/worker/http";
import { createHandshake } from "../../../src/worker/websocket-handshake";
import { ORIGIN, send, upgradeHeaders } from "../../support/requests";
import { createToken, type HranaStub, TestClient } from "../../support/web-socket";

let uuid: string;
let stub: HranaStub;

beforeEach(() => {
  uuid = crypto.randomUUID();
  stub = env.HRANA_DO.getByName(uuid);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function connect(token?: string): Promise<TestClient> {
  const jwt = token ?? (await createToken(uuid));
  const client = await TestClient.connect(jwt);
  expect(await client.hello(jwt)).toEqual({ type: "hello_ok" });
  return client;
}

const storedKeys = () =>
  runInDurableObject(stub, (_instance, { storage }) => [...storage.kv.list()].map(([key]) => key));

describe("handshake", () => {
  it("confirms the negotiated subprotocol", async () => {
    const headers = upgradeHeaders("hrana3-protobuf, hrana2");
    const response = await send(`/${await createToken(uuid)}`, { headers });
    expect(response.status).toBe(101);
    expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("hrana3-protobuf");
    response.webSocket?.accept();
    response.webSocket?.close();
  });

  it("rejects unknown subprotocols", async () => {
    const headers = upgradeHeaders("hrana1");
    expect((await send(`/${await createToken(uuid)}`, { headers })).status).toBe(400);
  });

  it("rejects requests that the edge Worker has not authenticated", async () => {
    const response = await stub.fetch(`${ORIGIN}/${uuid}`, { headers: upgradeHeaders() });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "AUTH_JWT_INVALID" });
  });

  describe("after a change that the edge Worker has not seen", () => {
    /** Performs the handshake as if the edge Worker had queried D1 before the change. */
    async function handshake(jti: string) {
      const request = new Request(`${ORIGIN}/token`, { headers: upgradeHeaders() });
      const auth = { jti, databaseUuid: uuid, rw: true, expiresAt: null };
      return stub.fetch(await createHandshake(request, auth, "token"));
    }

    it("rejects a token that was revoked", async () => {
      await stub.revokeToken("racing");
      const response = await handshake("racing");
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: "AUTH_TOKEN_INACTIVE" });
      expect((await handshake("other")).status).toBe(101);
    });

    it("rejects a token that has expired", async () => {
      await stub.updateTokenExpiry("racing", epochSeconds() - 1);
      expect(await (await handshake("racing")).json()).toMatchObject({ code: "AUTH_JWT_EXPIRED" });
    });

    it("rejects all tokens of a database that was deleted", async () => {
      await stub.destroyDatabase();
      const response = await handshake("any");
      expect(await response.json()).toMatchObject({ code: "AUTH_TOKEN_INACTIVE" });
    });
  });
});

describe("requests", () => {
  it("executes statements, batches and sequences", async () => {
    const client = await connect();
    expect(await client.request({ type: "open_stream", stream_id: 0 })).toEqual({
      type: "response_ok",
      request_id: 1,
      response: { type: "open_stream" },
    });
    await client.request({ type: "sequence", stream_id: 0, sql: "CREATE TABLE t (a); SELECT 1" });
    const steps = [{ stmt: { sql: "INSERT INTO t VALUES ('שלום 🌍')" } }, { stmt: { sql: "bad" } }];
    expect(await client.request({ type: "batch", stream_id: 0, batch: { steps } })).toMatchObject({
      response: {
        result: { step_results: [{ affected_row_count: 1 }, null], step_errors: [null, {}] },
      },
    });
    expect(await client.execute("SELECT * FROM t")).toMatchObject({
      response: { result: { rows: [[{ type: "text", value: "שלום 🌍" }]] } },
    });
    expect(await client.execute("bad")).toMatchObject({
      type: "response_error",
      error: { code: "SQLITE_ERROR" },
    });
    client.socket.close(1000);
  });

  it("speaks Protobuf in binary frames", async () => {
    const jwt = await createToken(uuid);
    const client = await TestClient.connect(jwt, { protocol: "hrana3-protobuf" });
    const exchange = async (msg: Parameters<typeof create<typeof ClientMsgSchema>>[1]) => {
      client.socket.send(toBinary(ClientMsgSchema, create(ClientMsgSchema, msg)));
      return fromBinary(ServerMsgSchema, new Uint8Array((await client.receive()) as ArrayBuffer))
        .msg;
    };
    expect((await exchange({ msg: { case: "hello", value: { jwt } } })).case).toBe("helloOk");
    const request = { case: "execute" as const, value: { stmt: { sql: "SELECT '中文'" } } };
    const reply = await exchange({ msg: { case: "request", value: { requestId: 1, request } } });
    const response = reply.case === "responseOk" ? reply.value.response : undefined;
    const rows = response?.case === "execute" ? response.value.result?.rows : undefined;
    expect(rows?.[0]?.values[0]?.value.value).toBe("中文");
    client.socket.close(1000);
  });

  it("fetches cursors incrementally", async () => {
    const client = await connect();
    const sql =
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5) SELECT i FROM n";
    const open = {
      type: "open_cursor",
      stream_id: 0,
      cursor_id: 7,
      batch: { steps: [{ stmt: { sql } }] },
    };
    const fetch = { type: "fetch_cursor", cursor_id: 7, max_count: 4 };
    expect(await client.request(open)).toMatchObject({ response: { type: "open_cursor" } });
    expect(await client.request(open)).toMatchObject({ error: { code: "PROTOCOL_ERROR" } });

    const sizes: unknown[] = [];
    for (let done = false; !done; ) {
      const { response } = (await client.request(fetch)) as {
        response: { entries: unknown[]; done: boolean };
      };
      sizes.push(response.entries.length);
      done = response.done;
    }
    expect(sizes).toEqual([4, 3]);
    expect(await client.request(fetch)).toMatchObject({ response: { entries: [], done: true } });
    await client.request({ type: "close_cursor", cursor_id: 7 });
    expect(await client.request(fetch)).toMatchObject({ error: { code: "CURSOR_NOT_FOUND" } });
    client.socket.close(1000);
  });

  it("closes cursors that are idle or whose connection has ended", async () => {
    const [reader, writer] = [await connect(), await connect()];
    await writer.request({
      type: "sequence",
      stream_id: 0,
      sql: "CREATE TABLE t (a); INSERT INTO t VALUES (1), (2), (3)",
    });
    const steps = [{ stmt: { sql: "SELECT * FROM t" } }];
    const openCursor = async (cursorId: number) => {
      const cursor = { stream_id: 0, cursor_id: cursorId };
      await reader.request({ type: "open_cursor", ...cursor, batch: { steps } });
      await reader.request({ type: "fetch_cursor", cursor_id: cursorId, max_count: 2 });
    };
    await openCursor(1);
    const drop = () => writer.execute("ALTER TABLE t RENAME TO u");
    const dropBack = () => writer.execute("ALTER TABLE u RENAME TO t");
    vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ["Date"] });
    expect(await drop()).toMatchObject({ type: "response_ok" });
    expect(await dropBack()).toMatchObject({ type: "response_ok" });
    vi.useRealTimers();

    await openCursor(2);
    expect(await writer.execute("DROP TABLE t")).toMatchObject({
      error: { code: "SQLITE_LOCKED" },
    });
    reader.socket.close(1000);
    await reader.closed;
    expect(await writer.execute("DROP TABLE t")).toMatchObject({ type: "response_ok" });
    writer.socket.close(1000);
  });
});

describe("authentication", () => {
  it("handles requests that were sent before the hello response", async () => {
    const client = await TestClient.connect(await createToken(uuid));
    client.send({ type: "hello", jwt: await createToken(uuid) });
    client.send({ type: "request", request_id: 5, request: { type: "open_stream", stream_id: 0 } });
    expect(await client.receive()).toEqual({ type: "hello_ok" });
    expect(await client.receive()).toMatchObject({ type: "response_ok", request_id: 5 });
    client.socket.close(1000);
  });

  it("requires a hello message", async () => {
    const client = await TestClient.connect(await createToken(uuid));
    client.send({ type: "request", request_id: 1, request: { type: "open_stream", stream_id: 0 } });
    expect((await client.closed).code).toBe(1008);
  });

  it.each<[string, (jwt: string) => object]>([
    ["no token", () => ({ type: "hello" })],
    ["null", () => ({ type: "hello", jwt: null })],
    ["the token in the URL", (jwt) => ({ type: "hello", jwt })],
  ])("accepts a hello message with %s without querying D1 again", async (_label, toHello) => {
    const jwt = await createToken(uuid, { rw: false });
    const client = await TestClient.connect(jwt);
    await evictDurableObject(stub);
    const prepare = vi.spyOn(env.METADATA_DB, "prepare");
    client.send(toHello(jwt));
    expect(await client.receive()).toEqual({ type: "hello_ok" });
    expect(await client.execute("SELECT 1")).toMatchObject({ type: "response_ok" });
    expect(await client.execute("CREATE TABLE t (a)")).toMatchObject({
      error: { code: "SQLITE_READONLY" },
    });
    expect(prepare).not.toHaveBeenCalled();
    client.socket.close(1000);
  });

  it("fully verifies a first hello message with another token", async () => {
    const client = await TestClient.connect(await createToken(uuid, { rw: false }));
    const prepare = vi.spyOn(env.METADATA_DB, "prepare");
    const other = await createToken(uuid);
    prepare.mockClear();
    expect(await client.hello(other)).toEqual({ type: "hello_ok" });
    expect(prepare).toHaveBeenCalledOnce();
    expect(await client.execute("CREATE TABLE t (a)")).toMatchObject({ type: "response_ok" });
    client.socket.close(1000);
  });

  it.each<[string, () => Promise<string>, string]>([
    ["a malformed token", async () => "nope", "AUTH_JWT_INVALID"],
    ["a token for another database", () => createToken(crypto.randomUUID()), "AUTH_JWT_INVALID"],
    [
      "a revoked token",
      async () => {
        const jwt = await createToken(uuid, { jti: "revoked" });
        await env.METADATA_DB.prepare(
          "UPDATE api_tokens SET revoked_at = 1 WHERE jti = 'revoked'",
        ).run();
        return jwt;
      },
      "AUTH_TOKEN_INACTIVE",
    ],
  ])("rejects %s and closes the connection", async (_label, getToken, code) => {
    const token = await createToken(uuid);
    const [fresh, established] = [await TestClient.connect(token), await connect(token)];
    const other = await getToken();
    for (const client of [fresh, established]) {
      expect(await client.hello(other)).toMatchObject({ type: "hello_error", error: { code } });
      expect((await client.closed).code).toBe(1008);
    }
  });

  it("keeps the current access after a repeated hello message without a token", async () => {
    const client = await connect();
    await client.hello(await createToken(uuid, { rw: false }));
    expect(await client.hello(null)).toEqual({ type: "hello_ok" });
    expect(await client.execute("CREATE TABLE t (a)")).toMatchObject({
      error: { code: "SQLITE_READONLY" },
    });
    client.socket.close(1000);
  });

  it("does not restore the token in the URL without checking it again", async () => {
    const original = await createToken(uuid, { jti: "original" });
    const client = await connect(original);
    await client.hello(await createToken(uuid));
    await env.METADATA_DB.prepare(
      "UPDATE api_tokens SET revoked_at = 1 WHERE jti = 'original'",
    ).run();
    // The connection now belongs to the other token, so revoking the original one leaves it open.
    expect(await stub.revokeToken("original")).toBe(0);
    await evictDurableObject(stub);
    expect(await client.execute("SELECT 1")).toMatchObject({ type: "response_ok" });
    expect(await client.hello(original)).toMatchObject({
      type: "hello_error",
      error: { code: "AUTH_TOKEN_INACTIVE" },
    });
    expect((await client.closed).code).toBe(1008);
  });

  it("rejects a hello message after the token in the URL has expired", async () => {
    const jwt = await createToken(uuid, { exp: epochSeconds() + 100 });
    const clients = [await TestClient.connect(jwt), await TestClient.connect(jwt)];
    vi.useFakeTimers({ now: Date.now() + 101_000, toFake: ["Date"] });
    for (const [i, client] of clients.entries()) {
      expect(await client.hello(i === 0 ? null : jwt)).toMatchObject({
        type: "hello_error",
        error: { code: "AUTH_JWT_EXPIRED" },
      });
      expect((await client.closed).code).toBe(1008);
    }
  });

  it("replaces the permissions when a client authenticates again", async () => {
    const client = await connect();
    await client.execute("CREATE TABLE t (a)");
    await client.hello(await createToken(uuid, { rw: false }));
    expect(await client.execute("DROP TABLE t")).toMatchObject({
      error: { code: "SQLITE_READONLY" },
    });
    await client.hello("invalid");
    expect((await client.closed).code).toBe(1008);
  });

  it("applies the new permissions to cursors that are already open", async () => {
    const client = await connect();
    await client.execute("CREATE TABLE t AS SELECT 1 AS a");
    const steps = [{ stmt: { sql: "VALUES (1), (2)" } }, { stmt: { sql: "DELETE FROM t" } }];
    await client.request({ type: "open_cursor", stream_id: 0, cursor_id: 1, batch: { steps } });
    await client.request({ type: "fetch_cursor", cursor_id: 1, max_count: 1 });
    await client.hello(await createToken(uuid, { rw: false }));
    const rest = await client.request({ type: "fetch_cursor", cursor_id: 1, max_count: 100 });
    const { entries } = (rest as { response: { entries: unknown[] } }).response;
    expect(entries.at(-1)).toMatchObject({
      type: "step_error",
      step: 1,
      error: { code: "SQLITE_READONLY" },
    });
    client.socket.close(1000);
  });

  it("limits the size of messages before parsing them, especially the first one", async () => {
    const newcomer = await TestClient.connect(await createToken(uuid));
    // This is not valid JSON, so parsing it would result in the code 1002.
    newcomer.socket.send(`[${" ".repeat(16 * 1024)}`);
    expect((await newcomer.closed).code).toBe(1009);

    const client = await connect();
    const sql = `SELECT 1 /* ${"x".repeat(50_000)} */`;
    expect(await client.execute(sql)).toMatchObject({ type: "response_ok" });
    client.socket.send(" ".repeat(MAX_REQUEST_BYTES + 1));
    expect((await client.closed).code).toBe(1009);
  });

  it("closes a connection for malformed messages", async () => {
    const client = await connect();
    client.socket.send("{");
    expect((await client.closed).code).toBe(1002);
  });
});

describe("token changes", () => {
  it("disconnects only the clients of a revoked token", async () => {
    const jwt = await createToken(uuid, { jti: "revoked" });
    const revoked = await connect(jwt);
    // A connection counts as authenticated even before its hello message.
    const waiting = await TestClient.connect(jwt);
    const other = await connect(await createToken(uuid, { jti: "other" }));
    expect(await stub.revokeToken("revoked")).toBe(2);
    for (const { closed } of [revoked, waiting]) {
      expect(await closed).toEqual({ code: 1008, reason: "API key was revoked" });
    }
    expect(await other.execute("SELECT 1")).toMatchObject({ type: "response_ok" });
    other.socket.close(1000);
  });

  /**
   * Delays the result of the next D1 query until `resume()` is called.
   *
   * The Durable Object polls a flag, because it cannot await a promise of the test's own context.
   */
  function pauseAuthentication() {
    const { METADATA_DB: db } = env;
    const prepare = db.prepare.bind(db);
    const state = { isWaiting: false, isResumed: false };
    vi.spyOn(db, "prepare").mockImplementationOnce((sql) => {
      const statement = prepare(sql);
      const bind = statement.bind.bind(statement);
      statement.bind = (...values) => {
        const bound = bind(...values);
        const first = bound.first.bind(bound) as () => Promise<unknown>;
        bound.first = async () => {
          const row = await first();
          state.isWaiting = true;
          while (!state.isResumed) await scheduler.wait(1);
          return row as never;
        };
        return bound;
      };
      return statement;
    });
    return {
      started: () => vi.waitFor(() => expect(state.isWaiting).toBe(true)),
      resume: () => {
        state.isResumed = true;
      },
    };
  }

  it("rejects a token that is revoked while D1 is being queried", async () => {
    const jwt = await createToken(uuid, { jti: "racing" });
    const client = await TestClient.connect(await createToken(uuid));
    const { started, resume } = pauseAuthentication();
    const reply = client.hello(jwt);
    await started();
    expect(await stub.revokeToken("racing")).toBe(0);
    resume();
    expect(await reply).toMatchObject({
      type: "hello_error",
      error: { code: "AUTH_TOKEN_INACTIVE" },
    });
    expect((await client.closed).code).toBe(1008);
  });

  it("applies an expiry that is shortened while D1 is being queried", async () => {
    const jwt = await createToken(uuid, { jti: "racing" });
    const client = await TestClient.connect(await createToken(uuid));
    const { started, resume } = pauseAuthentication();
    const reply = client.hello(jwt);
    await started();
    await stub.updateTokenExpiry("racing", epochSeconds() + 100);
    resume();
    expect(await reply).toEqual({ type: "hello_ok" });
    vi.useFakeTimers({ now: Date.now() + 101_000, toFake: ["Date"] });
    // Every request gets the reason, because clients send several at once.
    for (let i = 0; i < 2; i++) {
      expect(await client.execute("SELECT 1")).toMatchObject({
        error: { code: "AUTH_JWT_EXPIRED" },
      });
    }
    expect(await client.hello(await createToken(uuid))).toEqual({ type: "hello_ok" });
    expect(await client.execute("SELECT 1")).toMatchObject({ type: "response_ok" });
  });

  it("persists a shortened expiry across hibernation", async () => {
    const client = await connect(await createToken(uuid, { jti: "rotated" }));
    await stub.updateTokenExpiry("rotated", epochSeconds() + 100);
    await stub.updateTokenExpiry("rotated", epochSeconds() + 5_000);
    await evictDurableObject(stub);
    expect(await client.execute("SELECT 1")).toMatchObject({ type: "response_ok" });
    vi.useFakeTimers({ now: Date.now() + 101_000, toFake: ["Date"] });
    expect(await client.execute("SELECT 1")).toMatchObject({ error: { code: "AUTH_JWT_EXPIRED" } });
  });

  it("honors the expiry of the JWT itself", async () => {
    const client = await connect(await createToken(uuid, { exp: epochSeconds() + 100 }));
    vi.useFakeTimers({ now: Date.now() + 101_000, toFake: ["Date"] });
    expect(await client.execute("SELECT 1")).toMatchObject({ error: { code: "AUTH_JWT_EXPIRED" } });
  });
});

describe("connection settings", () => {
  it("enables foreign keys again after a cursor that disabled them was abandoned", async () => {
    const client = await connect();
    const sql = "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p_id REFERENCES p (id));";
    await client.request({ type: "sequence", stream_id: 0, sql });
    const steps = [{ stmt: { sql: "PRAGMA foreign_keys = OFF" } }];
    await client.request({ type: "open_cursor", stream_id: 0, cursor_id: 1, batch: { steps } });
    await client.request({ type: "fetch_cursor", cursor_id: 1, max_count: 1 });
    await client.request({ type: "close_cursor", cursor_id: 1 });
    expect(await client.execute("INSERT INTO c VALUES (1)")).toMatchObject({
      error: { code: "SQLITE_CONSTRAINT_FOREIGNKEY" },
    });
    client.socket.close(1000);
  });
});

describe("lifecycle", () => {
  it("keeps the authentication and stored SQL during hibernation", async () => {
    const client = await connect();
    const sql = `SELECT '저장 ${"x".repeat(5_000)}'`;
    await client.request({ type: "store_sql", sql_id: 1, sql });
    await evictDurableObject(stub);
    const stored = { type: "execute", stream_id: 0, stmt: { sql_id: 1 } };
    expect(await client.request(stored)).toMatchObject({ type: "response_ok" });
    expect(await storedKeys()).toHaveLength(1);
    client.socket.close(1000);
    await client.closed;
    expect(await storedKeys()).toEqual([]);
  });

  it("limits the SQL texts that a connection stores, also across hibernation", async () => {
    const client = await connect(await createToken(uuid, { rw: false }));
    const sql = "x".repeat(1_900_000);
    const store = (sqlId: number) => client.request({ type: "store_sql", sql_id: sqlId, sql });
    for (let sqlId = 0; sqlId < 8; sqlId++) {
      expect(await store(sqlId)).toMatchObject({ type: "response_ok" });
    }
    await evictDurableObject(stub);
    expect(await store(8)).toMatchObject({ error: { code: "STORED_SQL_TOO_LARGE" } });
    await client.request({ type: "close_sql", sql_id: 0 });
    expect(await store(8)).toMatchObject({ type: "response_ok" });
    client.socket.close(1000);
  });

  it("deletes stored SQL of connections that no longer exist", async () => {
    await runInDurableObject(stub, (_instance, { storage }) => {
      storage.kv.put("ws_sql:gone:1", "SELECT 1");
    });
    await evictDurableObject(stub);
    expect(await storedKeys()).toEqual([]);
  });

  it("does not create a hidden table unless a client stores SQL", async () => {
    const client = await connect();
    expect(await client.execute("SELECT count(*) FROM sqlite_schema")).toMatchObject({
      response: { result: { rows: [[{ type: "integer", value: "0" }]] } },
    });
    client.socket.close(1000);
  });

  it.each([
    [1000, "완료", { code: 1000, reason: "완료" }],
    [1001, "leaving", { code: 1001, reason: "leaving" }],
    [4001, "custom", { code: 4001, reason: "custom" }],
    [undefined, undefined, { code: 1000 }],
  ])("completes the closing handshake for code %s", async (code, reason, expected) => {
    const client = await connect();
    client.socket.close(code, reason);
    expect(await client.closed).toMatchObject(expected);
  });

  it("disconnects clients when the database is reset or restarted", async () => {
    const first = await connect();
    await stub.resetDatabase();
    expect((await first.closed).code).toBe(1012);

    const second = await connect();
    await second.execute("CREATE TABLE t (a)");
    // Passing the RPC promise to expect() directly would create a second, unhandled one.
    const restart = async () => stub.restart();
    await expect(restart()).rejects.toThrow(/restarting/);
    expect(await second.closed).toEqual({ code: 1012, reason: "The database is restarting" });

    stub = env.HRANA_DO.getByName(uuid);
    const third = await connect();
    expect(await third.execute("SELECT count(*) FROM t")).toMatchObject({ type: "response_ok" });
    third.socket.close(1000);
  });
});
