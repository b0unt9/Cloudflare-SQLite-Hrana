import { type Client, createClient, type InValue, type LibsqlBatchError } from "@libsql/client";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { UNICODE_SAMPLES } from "./hrana";
import { startServer, type TestDatabase, type TestServer, type TestToken } from "./server";

/**
 * Defines the tests for one transport.
 *
 * Each transport has a test file of its own, so that both can run in parallel.
 */
export function describeLibsqlClient(transport: "http" | "ws"): void {
  let server: TestServer;
  let database: TestDatabase;
  let token: TestToken;
  let client: Client;
  const clients: Client[] = [];

  function connect({ jwt, webSocketUrl }: TestToken, options: { intMode?: "bigint" } = {}): Client {
    const access =
      transport === "http" ? { url: database.httpUrl, authToken: jwt } : { url: webSocketUrl };
    const connected = createClient({ ...access, ...options });
    clients.push(connected);
    return connected;
  }

  beforeAll(async () => {
    server = await startServer();
  });

  afterAll(async () => {
    await server.close();
  });

  beforeEach(async () => {
    database = await server.createDatabase();
    token = await database.createToken();
    client = connect(token);
    expect(client.protocol).toBe(transport);
    await client.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE)");
  });

  afterEach(() => {
    for (const connected of clients.splice(0)) connected.close();
  });

  const count = async () => (await client.execute("SELECT count(*) AS n FROM t")).rows[0]?.n;

  it("returns rows, columns, affected rows and the last row ID", async () => {
    const inserted = await client.execute({
      sql: "INSERT INTO t (name) VALUES (?), (?)",
      args: ["하나", "два"],
    });
    expect([inserted.rowsAffected, inserted.lastInsertRowid]).toEqual([2, 2n]);
    const { columns, rows } = await client.execute("SELECT id, name AS 이름 FROM t ORDER BY id");
    expect(columns).toEqual(["id", "이름"]);
    expect(rows.map((row) => [row.id, row.이름])).toEqual([
      [1, "하나"],
      [2, "два"],
    ]);
  });

  it("round-trips every type of value", async () => {
    const values: InValue[] = [null, 1.5, "", ...UNICODE_SAMPLES, "x".repeat(200_000)];
    const { rows } = await client.execute({
      sql: `SELECT ${values.map(() => "?").join()}`,
      args: values,
    });
    expect(Array.from({ length: values.length }, (_, i) => rows[0]?.[i])).toEqual(values);
    const blob = new Uint8Array([0, 128, 255]);
    const result = await client.execute({ sql: "SELECT ?", args: [blob] });
    expect(new Uint8Array(result.rows[0]?.[0] as ArrayBuffer)).toEqual(blob);
  });

  it("binds bigint arguments as integers and numbers as floats", async () => {
    const sql = "SELECT typeof(?1), ?1 / ?2, typeof(?3), ?3 / ?2";
    const { rows } = await client.execute({ sql, args: [5n, 2n, 5] });
    expect(Array.from({ length: 4 }, (_, i) => rows[0]?.[i])).toEqual(["integer", 2, "real", 2.5]);

    const precise = connect(token, { intMode: "bigint" });
    const largest = BigInt(Number.MAX_SAFE_INTEGER);
    const result = await precise.execute({ sql: "SELECT ?", args: [largest] });
    expect(result.rows[0]?.[0]).toBe(largest);
    await expect(client.execute({ sql: "SELECT ?", args: [largest + 1n] })).rejects.toMatchObject({
      code: "INTEGER_OVERFLOW",
    });
  });

  it("binds named arguments", async () => {
    const { rows } = await client.execute({
      sql: "SELECT :이름 || @b || $c || :이름 AS joined",
      args: { 이름: "가", b: "б", c: "ج" },
    });
    expect(rows[0]?.joined).toBe("가бج가");
    const missing = client.execute({ sql: "SELECT :a", args: { b: 1 } });
    await expect(missing).rejects.toMatchObject({ code: "ARGS_INVALID" });
  });

  it("commits a batch atomically", async () => {
    const results = await client.batch(
      [
        { sql: "INSERT INTO t VALUES (?, ?)", args: [1n, "a"] },
        { sql: "INSERT INTO t VALUES (?, ?)", args: [2n, "b"] },
        "SELECT name FROM t",
      ],
      "write",
    );
    expect(results.map((result) => result.rowsAffected)).toEqual([1, 1, 0]);
    expect(results[2]?.rows).toHaveLength(2);
  });

  it("rolls a batch back when a statement fails", async () => {
    const failed = client.batch(
      ["INSERT INTO t VALUES (1, 'a')", "INSERT INTO t VALUES (1, 'b')", "SELECT 1"],
      "write",
    );
    await expect(failed).rejects.toMatchObject({
      statementIndex: 1,
      code: "SQLITE_CONSTRAINT_PRIMARYKEY",
      message: expect.stringContaining("UNIQUE constraint failed"),
    } satisfies Partial<Record<keyof LibsqlBatchError, unknown>>);
    expect(await count()).toBe(0);
  });

  it("runs scripts and schema migrations", async () => {
    await client.executeMultiple(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY); -- 주석; комментарий
      CREATE TABLE child (parent_id INTEGER REFERENCES parent (id));
      INSERT INTO parent VALUES (1);
      INSERT INTO child VALUES (1);
      CREATE TRIGGER log AFTER INSERT ON parent BEGIN INSERT INTO t (name) VALUES (new.id); END;
    `);
    // Rebuilding a referenced table only works while foreign keys are disabled.
    await client.migrate([
      "CREATE TABLE parent_new (id INTEGER PRIMARY KEY, 메모 TEXT DEFAULT '없음')",
      "INSERT INTO parent_new (id) SELECT id FROM parent",
      "DROP TABLE parent",
      "ALTER TABLE parent_new RENAME TO parent",
    ]);
    expect((await client.execute("SELECT * FROM parent")).rows[0]?.메모).toBe("없음");
    await expect(client.execute("INSERT INTO child VALUES (404)")).rejects.toMatchObject({
      code: "SQLITE_CONSTRAINT_FOREIGNKEY",
    });
  });

  it("rejects interactive transactions without side effects", async () => {
    const transaction = await client.transaction("write");
    await expect(transaction.execute("INSERT INTO t VALUES (1, 'a')")).rejects.toMatchObject({
      code: "INTERACTIVE_TX_NOT_SUPPORTED",
    });
    transaction.close();
    expect(await count()).toBe(0);
  });

  it("lets a read-only token read but not write", async () => {
    await client.execute("INSERT INTO t VALUES (1, 'a')");
    const reader = connect(await database.createToken({ rw: false }));
    const [result] = await reader.batch(["SELECT * FROM t"], "read");
    expect(result?.rows).toHaveLength(1);
    for (const sql of [
      "DELETE FROM t",
      "WITH x AS (SELECT 1) DELETE FROM t",
      "SELECT * FROM pragma_optimize",
    ]) {
      await expect(reader.execute(sql)).rejects.toMatchObject({ code: "SQLITE_READONLY" });
      await expect(reader.batch([sql], "write")).rejects.toMatchObject({ code: "SQLITE_READONLY" });
    }
    await expect(reader.executeMultiple("SELECT 1; DROP TABLE t")).rejects.toMatchObject({
      code: "SQLITE_READONLY",
    });
    expect(await count()).toBe(1);
  });

  it("continues after the Durable Object hibernated", async () => {
    // Repeated statements make the client store their text on the server.
    const insert = (id: bigint) =>
      client.execute({ sql: "INSERT INTO t VALUES (?, ?)", args: [id, `이름 ${id}`] });
    await insert(1n);
    await insert(2n);
    await database.hibernate();
    await insert(3n);
    expect(await count()).toBe(3);
  });

  it("rejects a revoked token immediately, but not other tokens", async () => {
    const other = connect(await database.createToken());
    await other.execute("SELECT 1");
    await token.revoke();
    await expect(client.execute("SELECT 1")).rejects.toMatchObject({
      // The WebSocket client reconnects first if it has already noticed the disconnection.
      code: expect.stringMatching(
        /^(AUTH_TOKEN_INACTIVE|HRANA_CLOSED_ERROR|HRANA_WEBSOCKET_ERROR)$/,
      ),
    });
    await expect(client.execute("SELECT 1")).rejects.toThrow();
    expect((await other.execute("SELECT 1 AS one")).rows[0]?.one).toBe(1);
  });

  it("accepts a rotated token until its grace period ends", async () => {
    const replacement = connect(await database.createToken());
    await token.expireIn(2);
    await expect(client.execute("SELECT 1")).resolves.toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    await expect(client.execute("SELECT 1")).rejects.toMatchObject({
      code: expect.stringMatching(/^AUTH_(JWT_EXPIRED|TOKEN_INACTIVE)$/),
    });
    await expect(replacement.execute("SELECT 1")).resolves.toBeDefined();
  });
}
