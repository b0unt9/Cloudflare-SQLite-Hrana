import * as hrana from "@libsql/hrana-client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startServer, type TestDatabase, type TestServer, type TestToken } from "../support/server";

const ROW_COUNT = 25_000;
/** Produces more than 16 MB, which exceeds the limit for buffered responses. */
const LARGE_QUERY = `
  WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROW_COUNT})
  SELECT i, '행 🌍 ' || i, hex(zeroblob(400)), i + 0.5 FROM n
`;

let server: TestServer;
let database: TestDatabase;
let token: TestToken;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server.close();
});

beforeEach(async () => {
  database = await server.createDatabase();
  token = await database.createToken();
});

/** Opens a connection that offers a single subprotocol, which `openWs()` does not support. */
function openWebSocket(subprotocol: string): hrana.WsClient {
  const socket = new hrana.WebSocket(token.webSocketUrl, [subprotocol]);
  return new hrana.WsClient(socket as never, token.jwt);
}

const CLIENTS: [string, () => hrana.HttpClient | hrana.WsClient][] = [
  ["HTTP and Protobuf", () => hrana.openHttp(database.httpUrl, token.jwt, undefined, undefined, 3)],
  ["WebSocket and Protobuf", () => hrana.openWs(token.webSocketUrl, token.jwt, 3)],
  ["WebSocket and JSON", () => openWebSocket("hrana3")],
];

describe.each(CLIENTS)("@libsql/hrana-client with Hrana 3 over %s", (_label, open) => {
  let client: hrana.HttpClient | hrana.WsClient;

  beforeEach(async () => {
    client = open();
    expect(await client.getVersion()).toBe(3);
    return () => client.close();
  });

  it("streams a large result through a cursor", async () => {
    const stream = client.openStream();
    const batch = stream.batch(true);
    const query = batch.step().query(LARGE_QUERY);
    const [, result] = await Promise.all([batch.execute(), query]);
    const rows = result?.rows ?? [];
    expect(rows).toHaveLength(ROW_COUNT);
    // Comparing every row individually with expect() would take several seconds.
    const isIntact = rows.every(
      (row, i) =>
        row[0] === i + 1 &&
        row[1] === `행 🌍 ${i + 1}` &&
        String(row[2]).length === 800 &&
        row[3] === i + 1.5,
    );
    expect(isIntact).toBe(true);
    stream.close();
  });

  it("limits the same result if it is not read through a cursor", async () => {
    const stream = client.openStream();
    await expect(stream.query(LARGE_QUERY)).rejects.toMatchObject({ code: "RESPONSE_TOO_LARGE" });
    stream.close();
  });

  it("reports the outcome of every step of a cursor", async () => {
    const stream = client.openStream();
    await stream.sequence("CREATE TABLE t (a UNIQUE)");
    const batch = stream.batch(true);
    const begin = batch.step();
    const steps = [
      begin.run("BEGIN"),
      batch.step().condition(hrana.BatchCond.isAutocommit(batch)).run("SELECT 'skipped'"),
      batch.step().run("INSERT INTO t VALUES ('é'), ('ß')"),
      batch.step().run("INSERT INTO t VALUES ('é')"),
      batch.step().condition(hrana.BatchCond.ok(begin)).run("COMMIT"),
    ];
    const outcomes = Promise.allSettled(steps);
    await batch.execute();
    const [began, skipped, inserted, failed, committed] = await outcomes;
    expect(began?.status).toBe("fulfilled");
    expect(skipped).toEqual({ status: "fulfilled", value: undefined });
    expect(inserted).toMatchObject({ value: { affectedRowCount: 2 } });
    expect(failed).toMatchObject({ reason: { code: "SQLITE_CONSTRAINT_UNIQUE" } });
    expect(committed?.status).toBe("fulfilled");
    expect((await stream.queryValue("SELECT count(*) FROM t")).value).toBe(2);
    stream.close();
  });

  it("fails a cursor whose transaction remains open", async () => {
    const stream = client.openStream();
    const batch = stream.batch(true);
    const begin = batch.step().run("BEGIN");
    begin.catch(() => {});
    await expect(batch.execute()).rejects.toMatchObject({ code: "INTERACTIVE_TX_NOT_SUPPORTED" });
    stream.close();
  });

  it("supports stored SQL and the remaining stream requests", async () => {
    const stream = client.openStream();
    const owner = client instanceof hrana.WsClient ? client : (stream as hrana.HttpStream);
    const sql = owner.storeSql("SELECT ? || '!'");
    expect((await stream.queryValue([sql, ["안녕"]])).value).toBe("안녕!");
    expect((await stream.queryValue([sql, ["שלום"]])).value).toBe("שלום!");
    sql.close();
    expect(await stream.getAutocommit()).toBe(true);
    await expect(stream.describe("SELECT 1")).rejects.toMatchObject({
      code: "DESCRIBE_NOT_SUPPORTED",
    });
    stream.close();
  });
});
