import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signHranaJwt } from "../../src/worker/auth/hrana-jwt";
import type { Env } from "../../src/worker/env";
import { MAX_REQUEST_BYTES } from "../../src/worker/http";
import { handleRequest } from "../../src/worker/router";
import { createRateLimiter } from "../support/rate-limit";
import { expectError, ORIGIN, onlyBindings, send, upgradeHeaders } from "../support/requests";
import { createToken, TestClient } from "../support/web-socket";

// The router imports this module on demand. Compiling it takes seconds on a busy machine, which must
// not count towards the timeout of the first test that needs it.
await import("../../src/worker/graphql/handler");

const NO_BINDINGS = onlyBindings();
/** Bindings that the first step of every HTTP request to the Hrana API needs. */
const ONLY_HTTP_IP_LIMIT = onlyBindings({
  HTTP_IP_RATE_LIMITER: createRateLimiter(Infinity),
  HTTP_IP_RATE_LIMIT_ENABLED: "true",
});
/** Has the form of a token, but no valid signature. */
const FORGED_TOKEN = "eyJhbGciOiJIUzI1NiJ9.e30.c2lnbmF0dXJl";

afterEach(() => {
  vi.restoreAllMocks();
});

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

describe("requests without billed operations", () => {
  it.each(["/v2", "/v3", "/v3-protobuf"])("confirms support for %s", async (path) => {
    const response = await send(path, {}, ONLY_HTTP_IP_LIMIT);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it.each(["/v2/pipeline", "/v3-protobuf/cursor", "/anything"])(
    "answers the CORS preflight for %s",
    async (path) => {
      const response = await send(path, { method: "OPTIONS" }, NO_BINDINGS);
      expect(response.status).toBe(204);
      expect(response.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
    },
  );

  it.each(["GET", "HEAD"])("redirects %s / to the dashboard", async (method) => {
    const response = await send("/", { method }, NO_BINDINGS);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/dashboard");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("does not redirect other requests for /", async () => {
    const upgrade = await send("/", { headers: upgradeHeaders() }, NO_BINDINGS);
    await expectError(upgrade, 404, "NOT_FOUND");
    await expectError(await send("/", { method: "POST" }, NO_BINDINGS), 404, "NOT_FOUND");
  });

  it("does not allow other origins to use the dashboard API", async () => {
    const response = await send("/dashboard/graphql", { method: "OPTIONS" }, NO_BINDINGS);
    expect(response.status).toBe(204);
    expect([...response.headers.keys()].filter((name) => name.startsWith("access-"))).toEqual([]);
  });

  it.each([
    ["POST", "/v3", "GET"],
    ["GET", "/v2/pipeline", "POST"],
    ["PUT", "/v3/cursor", "POST"],
    ["GET", "/dashboard/graphql", "POST"],
    ["DELETE", `/${FORGED_TOKEN}`, "GET"],
  ])("rejects %s %s", async (method, path, allowed) => {
    const response = await send(path, { method }, NO_BINDINGS);
    expect(response.headers.get("Allow")).toBe(allowed);
    await expectError(response, 405, "METHOD_NOT_ALLOWED");
  });

  it.each([
    "/v1",
    "/v2/",
    "/v3/pipeline/x",
    "/two.segments",
    "/four.segments.are.many",
    "/a.b.c/",
    "/a.b.c%20",
    "/dashboard/missing",
    "/dashboards",
  ])("does not find %s", async (path) => {
    await expectError(await send(path, {}, NO_BINDINGS), 404, "NOT_FOUND");
  });

  it("does not find a database by its UUID, even if it exists", async () => {
    const uuid = crypto.randomUUID();
    await createToken(uuid);
    for (const headers of [{}, upgradeHeaders()]) {
      await expectError(await send(`/${uuid}`, { headers }, NO_BINDINGS), 404, "NOT_FOUND");
    }
  });

  it.each<Record<string, string>>([
    {},
    { Authorization: "Basic abc" },
    { Authorization: "Bearer" },
  ])("rejects missing credentials: %j", async (headers) => {
    const response = await send("/v2/pipeline", { method: "POST", headers }, ONLY_HTTP_IP_LIMIT);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    await expectError(response, 401, "AUTH_JWT_INVALID");
  });
});

describe("Hrana over HTTP", () => {
  const post = async (path: string, body: BodyInit, token?: string) =>
    send(path, {
      method: "POST",
      headers: bearer(token ?? (await createToken(crypto.randomUUID()))),
      body,
    });
  const SELECT = JSON.stringify({
    requests: [{ type: "execute", stmt: { sql: "SELECT '한 🌍'" } }, { type: "close" }],
  });

  it("executes a pipeline", async () => {
    const response = await post("/v2/pipeline", SELECT);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(await response.json()).toMatchObject({
      baton: null,
      results: [
        { type: "ok", response: { result: { rows: [[{ type: "text", value: "한 🌍" }]] } } },
        { type: "ok" },
      ],
    });
  });

  it("streams a cursor", async () => {
    const batch = { steps: [{ stmt: { sql: "SELECT 1" } }] };
    const response = await post("/v3/cursor", JSON.stringify({ batch }));
    expect(response.headers.get("Content-Type")).toBe("application/x-ndjson");
    expect((await new Response(response.body).text()).trim().split("\n")).toHaveLength(4);
  });

  it("reports malformed requests and invalid batons as JSON, also to Protobuf clients", async () => {
    await expectError(await post("/v3/pipeline", "{"), 400, "PROTOCOL_ERROR");
    const garbage = new Uint8Array([255]);
    await expectError(await post("/v3-protobuf/pipeline", garbage), 400, "PROTOCOL_ERROR");
    const unknown = JSON.stringify({ baton: "unknown", requests: [] });
    await expectError(await post("/v3/pipeline", unknown), 400, "BATON_INVALID");
    const cursor = JSON.stringify({ baton: "unknown", batch: { steps: [] } });
    await expectError(await post("/v3/cursor", cursor), 400, "BATON_INVALID");
  });

  it("limits the request size with and without a Content-Length header", async () => {
    const large = new Uint8Array(MAX_REQUEST_BYTES + 1).fill(0x20);
    await expectError(await post("/v2/pipeline", large), 413, "REQUEST_TOO_LARGE");
    const stream = new Response(large).body as ReadableStream;
    await expectError(await post("/v2/pipeline", stream), 413, "REQUEST_TOO_LARGE");
  });

  it.each(["/v2/pipeline", "/v3/cursor"])(
    "rejects a token that is revoked while the body of %s is being sent",
    async (path) => {
      const jti = crypto.randomUUID();
      const token = await createToken(crypto.randomUUID(), { jti });
      const revoke = env.METADATA_DB.prepare("UPDATE api_tokens SET revoked_at = 1 WHERE jti = ?");
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await revoke.bind(jti).run();
            const steps = [{ stmt: { sql: "SELECT 1" } }];
            const text = JSON.stringify({ requests: [], batch: { steps } });
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      await expectError(await post(path, body, token), 401, "AUTH_TOKEN_INACTIVE");
    },
  );

  it("neither reads the body nor queries D1 for a forged token", async () => {
    const pull = vi.fn();
    const body = new ReadableStream({ pull }, { highWaterMark: 0 });
    const init = { method: "POST", headers: bearer("a.b.c"), body };
    const response = await send("/v2/pipeline", init, { JWT_SECRET: env.JWT_SECRET } as Env);
    await expectError(response, 401, "AUTH_JWT_INVALID");
    expect(pull).not.toHaveBeenCalled();
  });

  it("accepts a request that just fits, even if RPC needs two bytes per character", async () => {
    const sql = (padding: string) =>
      JSON.stringify({ requests: [{ type: "sequence", sql: `SELECT 1 /* 🌍 ${padding} */` }] });
    const available = MAX_REQUEST_BYTES - new TextEncoder().encode(sql("")).byteLength;
    const response = await post("/v2/pipeline", sql("x".repeat(available)));
    expect(await response.json()).toMatchObject({ results: [{}] });
  });

  it("returns a result that just fits, even if RPC needs two bytes per character", async () => {
    const sql =
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20) SELECT '🌍' || hex(zeroblob(?)) FROM n";
    const query = async (bytes: number) => {
      const args = [{ type: "integer", value: String(bytes) }];
      const requests = [{ type: "execute", stmt: { sql, args } }];
      const response = await post("/v2/pipeline", JSON.stringify({ requests }));
      expect(response.status).toBe(200);
      const { results } = (await response.json()) as { results: [{ type: string }] };
      return results[0].type;
    };
    expect(await query(209_000)).toBe("ok");
    expect(await query(210_000)).toBe("error");
  });
});

describe("Hrana over WebSocket", () => {
  /** Bindings for the steps that need no D1 query and no Durable Object. */
  const STATELESS = {
    JWT_SECRET: env.JWT_SECRET,
    WS_IP_RATE_LIMITER: createRateLimiter(Infinity),
    WS_IP_RATE_LIMIT_ENABLED: "true",
    WS_DB_RATE_LIMITER: createRateLimiter(Infinity),
    WS_DB_RATE_LIMIT_ENABLED: "true",
  };
  const upgrade = (token: string, bindings?: Env, headers: Record<string, string> = {}) =>
    send(`/${token}`, { headers: { ...upgradeHeaders(), ...headers } }, bindings);

  it("hands the connection over to the Durable Object of the database", async () => {
    const token = await createToken(crypto.randomUUID());
    const client = await TestClient.connect(token);
    expect(await client.hello(token)).toEqual({ type: "hello_ok" });
    expect(await client.execute("SELECT 1")).toMatchObject({ type: "response_ok" });
    client.socket.close(1000);
  });

  it("requires a WebSocket upgrade without repeating the token", async () => {
    for (const headers of [undefined, { Upgrade: "h2c" }]) {
      const response = await send(`/${FORGED_TOKEN}`, { headers }, onlyBindings(STATELESS));
      expect(response.headers.get("Upgrade")).toBe("websocket");
      expect(await response.clone().text()).not.toContain(FORGED_TOKEN);
      await expectError(response, 426, "UPGRADE_REQUIRED");
    }
  });

  it("ignores the case of the Upgrade header", async () => {
    const token = await createToken(crypto.randomUUID());
    const response = await upgrade(token, env, { Upgrade: "WebSocket" });
    expect(response.status).toBe(101);
    response.webSocket?.accept();
    response.webSocket?.close();
  });

  it("rejects invalid tokens without querying D1", async () => {
    const claims = { jti: "t", db_uuid: crypto.randomUUID(), rw: true, iat: 1 };
    const expired = await signHranaJwt({ ...claims, exp: 2 }, env.JWT_SECRET);
    const badUuid = await signHranaJwt({ ...claims, db_uuid: "../other" }, env.JWT_SECRET);
    const wrongSecret = await signHranaJwt(claims, "x".repeat(32));
    for (const [token, code] of [
      [FORGED_TOKEN, "AUTH_JWT_INVALID"],
      [wrongSecret, "AUTH_JWT_INVALID"],
      [badUuid, "AUTH_JWT_INVALID"],
      [expired, "AUTH_JWT_EXPIRED"],
    ] as const) {
      const response = await upgrade(token, onlyBindings(STATELESS));
      expect(await response.clone().text()).not.toContain(token);
      await expectError(response, 401, code);
    }
  });

  it.each(["revoked_at = 1", "expires_at = 1"])(
    "does not wake the Durable Object for a token with %s",
    async (change) => {
      const token = await createToken(crypto.randomUUID());
      await env.METADATA_DB.prepare(`UPDATE api_tokens SET ${change}`).run();
      const bindings = onlyBindings({ ...STATELESS, METADATA_DB: env.METADATA_DB });
      await expectError(await upgrade(token, bindings), 401, "AUTH_TOKEN_INACTIVE");
    },
  );

  it("does not wake the Durable Object of a database that no longer exists", async () => {
    const token = await createToken(crypto.randomUUID());
    await env.METADATA_DB.prepare("DELETE FROM databases").run();
    const bindings = onlyBindings({ ...STATELESS, METADATA_DB: env.METADATA_DB });
    await expectError(await upgrade(token, bindings), 401, "AUTH_TOKEN_INACTIVE");
  });

  it("ignores internal headers of clients and keeps the token out of the forwarded URL", async () => {
    const uuid = crypto.randomUUID();
    const token = await createToken(uuid, { jti: "reader", rw: false });
    const forwarded: Request[] = [];
    const namespace = {
      getByName: (name: string) => {
        expect(name).toBe(uuid);
        return {
          fetch: async (request: Request) => {
            forwarded.push(request);
            return new Response(null);
          },
        };
      },
    };
    const forgedAuth = { jti: "admin", databaseUuid: uuid, rw: true, expiresAt: null };
    await upgrade(
      token,
      { ...env, HRANA_DO: namespace as unknown as Env["HRANA_DO"] },
      {
        "X-Hrana-Internal-Session": JSON.stringify({ auth: forgedAuth, tokenHash: "" }),
        "x-hrana-internal-other": "forged",
      },
    );
    const [request] = forwarded;
    expect(request?.url).toBe(`${ORIGIN}/${uuid}`);
    expect(JSON.stringify([...(request?.headers ?? [])])).not.toContain(token);
    expect(request?.headers.has("x-hrana-internal-other")).toBe(false);
    expect(JSON.parse(request?.headers.get("x-hrana-internal-session") ?? "")).toEqual({
      auth: { jti: "reader", databaseUuid: uuid, rw: false, expiresAt: null },
      tokenHash: expect.stringMatching(/^[\w+/]{43}=$/),
    });
  });

  it("logs unexpected errors without the token", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const token = await createToken(crypto.randomUUID());
    const namespace = {
      getByName: () => {
        throw new Error(`Failed to fetch ${ORIGIN}/${token}`);
      },
    };
    const bindings = { ...env, HRANA_DO: namespace as unknown as Env["HRANA_DO"] };
    await expectError(await upgrade(token, bindings), 500, "INTERNAL_ERROR");
    const output = JSON.stringify(log.mock.calls);
    expect(output).toContain(`Failed to fetch ${ORIGIN}/<REDACTED_TOKEN>`);
    expect(output).not.toContain(token);
  });
});

describe("dashboard API", () => {
  const post = (headers: Record<string, string>, bindings: Partial<Env>) =>
    handleRequest(
      new Request("http://localhost/dashboard/graphql", { method: "POST", headers, body: "{}" }),
      bindings as Env,
      createExecutionContext(),
    );

  it("fails closed while Cloudflare Access is not configured", async () => {
    const response = await post({ "Content-Type": "application/json" }, { ACCESS_AUD: "" });
    await expectError(response, 500, "AUTH_MISCONFIGURED");
  });

  it("requires a JSON content type", async () => {
    const development = { ENVIRONMENT: "development", ACCESS_DEV_BYPASS: "true" };
    const response = await post({ "Content-Type": "text/plain" }, development);
    await expectError(response, 415, "UNSUPPORTED_MEDIA_TYPE");
  });
});
