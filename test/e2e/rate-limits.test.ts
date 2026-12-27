import { randomBytes } from "node:crypto";
import { get } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type TestServer } from "../support/server";

let server: TestServer;

beforeAll(async () => {
  // Keeps all limits and switches of wrangler.jsonc.
  server = await startServer({});
});

afterAll(async () => {
  await server.close();
});

/** Performs a handshake from a client address and returns its status. */
function upgrade(webSocketUrl: string, address: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const request = get(webSocketUrl.replace("ws:", "http:"), {
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Protocol": "hrana3",
        "CF-Connecting-IP": address,
      },
    });
    request.on("upgrade", ({ statusCode }, socket) => {
      socket.destroy();
      resolve(statusCode);
    });
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on("error", reject);
  });
}

describe("default rate limits", () => {
  it("limit handshakes, but neither open connections nor HTTP", { timeout: 60_000 }, async () => {
    const database = await server.createDatabase();
    const { jwt, webSocketUrl } = await database.createToken();
    // Local counters start again with every minute of the clock, which must not happen midway.
    const remaining = 60_000 - (Date.now() % 60_000);
    if (remaining < 20_000) await sleep(remaining);

    const webSocket = createClient({ url: webSocketUrl });
    await webSocket.execute("SELECT 1");
    const connect = async (count: number, toAddress: (i: number) => string) => {
      const statuses = new Set<number | undefined>();
      for (let i = 0; i < count; i++) statuses.add(await upgrade(webSocketUrl, toAddress(i)));
      return [...statuses];
    };

    // 20 handshakes per address, which is a whole /64 network for IPv6.
    expect(await connect(20, (i) => `2001:db8:0:1::${i + 1}`)).toEqual([101]);
    expect(await connect(1, () => "2001:db8:0:1:ffff::")).toEqual([429]);
    // 60 handshakes per database, one of which the client has already used.
    expect(await connect(39, (i) => `192.0.2.${1 + (i % 2)}`)).toEqual([101]);
    expect(await connect(1, () => "192.0.2.3")).toEqual([429]);

    for (let i = 0; i < 100; i++) await webSocket.execute("SELECT 1");
    const http = createClient({ url: database.httpUrl, authToken: jwt });
    expect((await http.execute("SELECT 1 AS one")).rows[0]?.one).toBe(1);
    webSocket.close();
    http.close();
  });
});
