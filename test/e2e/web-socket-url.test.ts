import { type Client, createClient } from "@libsql/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startServer, type TestDatabase, type TestServer, type TestToken } from "../support/server";

let server: TestServer;
let database: TestDatabase;
let token: TestToken;
const clients: Client[] = [];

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

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

function connect(url: string, authToken?: string): Client {
  const client = createClient({ url, ...(authToken === undefined ? {} : { authToken }) });
  clients.push(client);
  return client;
}

describe("WebSocket URL with an API token", () => {
  it("works whether or not the client also sends the token itself", async () => {
    for (const authToken of [undefined, token.jwt]) {
      const { rows } = await connect(token.webSocketUrl, authToken).execute("SELECT 'é' AS a");
      expect(rows[0]?.a).toBe("é");
    }
  });

  it("applies the permissions of a different token that the client sends", async () => {
    const reader = await database.createToken({ rw: false });
    const client = connect(token.webSocketUrl, reader.jwt);
    await expect(client.execute("CREATE TABLE t (a)")).rejects.toMatchObject({
      code: "SQLITE_READONLY",
    });
  });

  it("rejects a token for another database that the client sends", async () => {
    const other = await (await server.createDatabase()).createToken();
    const client = connect(token.webSocketUrl, other.jwt);
    await expect(client.execute("SELECT 1")).rejects.toMatchObject({ code: "AUTH_JWT_INVALID" });
  });

  it("does not accept connections with a revoked token or a database UUID", async () => {
    const revoked = await database.createToken();
    await revoked.revoke();
    const byUuid = `${database.httpUrl.replace("http", "ws")}/${database.uuid}`;
    for (const client of [connect(revoked.webSocketUrl), connect(byUuid, token.jwt)]) {
      await expect(client.execute("SELECT 1")).rejects.toMatchObject({
        code: "HRANA_WEBSOCKET_ERROR",
      });
    }
  });
});
