import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import {
  enforceRateLimit,
  normalizeAddress,
  type RateLimitName,
} from "../../src/worker/rate-limit";
import { expectHranaError } from "../support/hrana-error";
import { createRateLimiter } from "../support/rate-limit";
import { expectError, onlyBindings, send, upgradeHeaders } from "../support/requests";
import { createToken, TestClient } from "../support/web-socket";

const NAMES: readonly RateLimitName[] = ["HTTP_IP", "HTTP_DB", "WS_IP", "WS_DB"];

/** Creates the four limiters and the bindings that contain them. */
function createLimits(limits: Partial<Record<RateLimitName, number>> = {}) {
  const limiters = {
    HTTP_IP: createRateLimiter(limits.HTTP_IP ?? Infinity),
    HTTP_DB: createRateLimiter(limits.HTTP_DB ?? Infinity),
    WS_IP: createRateLimiter(limits.WS_IP ?? Infinity),
    WS_DB: createRateLimiter(limits.WS_DB ?? Infinity),
  };
  const bindings: Partial<Env> = Object.fromEntries(
    NAMES.flatMap((name) => [
      [`${name}_RATE_LIMITER`, limiters[name]],
      [`${name}_RATE_LIMIT_ENABLED`, "true"],
    ]),
  );
  return { limiters, bindings };
}

const callsByName = (limiters: ReturnType<typeof createLimits>["limiters"]) =>
  Object.fromEntries(NAMES.map((name) => [name, Object.fromEntries(limiters[name].calls)]));

let uuid: string;
let token: string;

beforeEach(async () => {
  uuid = crypto.randomUUID();
  token = await createToken(uuid);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const SELECT = JSON.stringify({
  requests: [{ type: "execute", stmt: { sql: "SELECT 1" } }, { type: "close" }],
});
const query = (bindings: Env, jwt = token, headers: Record<string, string> = {}) =>
  send(
    "/v2/pipeline",
    { method: "POST", headers: { Authorization: `Bearer ${jwt}`, ...headers }, body: SELECT },
    bindings,
  );
/** Performs a handshake and closes the connection at once if it succeeds. */
async function upgrade(bindings: Env, jwt = token, headers: Record<string, string> = {}) {
  const init = { headers: { ...upgradeHeaders(), ...headers } };
  const response = await send(`/${jwt}`, init, bindings);
  response.webSocket?.accept();
  response.webSocket?.close();
  return response;
}

describe("normalizeAddress", () => {
  it.each([
    ["192.0.2.1", "192.0.2.1"],
    [" 192.0.2.1 ", "192.0.2.1"],
    ["::ffff:192.0.2.1", "192.0.2.1"],
    ["::FFFF:c000:0201", "192.0.2.1"],
    ["0:0:0:0:0:ffff:192.0.2.1", "192.0.2.1"],
    ["2001:db8:1234:5678::1", "2001:0db8:1234:5678::/64"],
    ["2001:DB8:1234:5678:9abc:def0:1234:5678", "2001:0db8:1234:5678::/64"],
    ["2001:db8::1", "2001:0db8:0000:0000::/64"],
    ["2001:db8:0:5::", "2001:0db8:0000:0005::/64"],
    ["2001:db8:1:2:3:4:5::", "2001:0db8:0001:0002::/64"],
    ["::1", "0000:0000:0000:0000::/64"],
    ["::", "0000:0000:0000:0000::/64"],
    ["::ffff:0:1:2", "0000:0000:0000:0000::/64"],
    ["Unknown", "unknown"],
    ["2001:db8::x", "2001:db8::x"],
  ])("converts %s to %s", (address, expected) => {
    expect(normalizeAddress(address)).toBe(expected);
  });
});

describe("enforceRateLimit", () => {
  it.each(["true", "TRUE", "1", "on", undefined, "", "yes"])(
    "enforces the limit if the switch is %j",
    async (flag) => {
      const limiter = createRateLimiter(1);
      const bindings = { ...env, WS_IP_RATE_LIMITER: limiter, WS_IP_RATE_LIMIT_ENABLED: flag };
      await enforceRateLimit(bindings, "WS_IP", "key");
      await expectHranaError(() => enforceRateLimit(bindings, "WS_IP", "key"), "RATE_LIMITED");
      await enforceRateLimit(bindings, "WS_IP", "other");
    },
  );

  it.each(["false", "False", "0", "off", " OFF ", false])(
    "does not call the limiter if the switch is %j",
    async (flag) => {
      const limiter = createRateLimiter(0);
      // Variables in wrangler.jsonc may also be booleans, although the type does not say so.
      const flags = { WS_IP_RATE_LIMIT_ENABLED: flag as string };
      await enforceRateLimit({ ...env, WS_IP_RATE_LIMITER: limiter, ...flags }, "WS_IP", "key");
      expect(limiter.calls.size).toBe(0);
    },
  );

  it("does nothing without a binding", async () => {
    await expect(enforceRateLimit({} as Env, "HTTP_DB", "key")).resolves.toBeUndefined();
  });

  it("works with the bindings of the runtime", async () => {
    for (const name of NAMES) {
      expect(env[`${name}_RATE_LIMITER`], name).toBeDefined();
      await expect(enforceRateLimit(env, name, "key")).resolves.toBeUndefined();
    }
  });
});

describe("limits by client address", () => {
  it("counts HTTP requests and handshakes separately", async () => {
    const { limiters, bindings } = createLimits();
    const headers = { "CF-Connecting-IP": "::ffff:192.0.2.1" };
    const all = { ...env, ...bindings };
    await send("/v3", { headers }, all);
    expect((await query(all, token, headers)).status).toBe(200);
    expect((await upgrade(all, token, headers)).status).toBe(101);
    expect(callsByName(limiters)).toEqual({
      HTTP_IP: { "192.0.2.1": 2 },
      HTTP_DB: { [uuid]: 1 },
      WS_IP: { "192.0.2.1": 1 },
      WS_DB: { [uuid]: 1 },
    });
  });

  it("uses the local address if Cloudflare did not add one", async () => {
    const { limiters, bindings } = createLimits();
    await send("/v3", {}, { ...env, ...bindings });
    expect([...limiters.HTTP_IP.calls.keys()]).toEqual(["127.0.0.1"]);
  });

  it("shares a limit among all addresses of an IPv6 /64 network", async () => {
    const { bindings } = createLimits({ HTTP_IP: 2, WS_IP: 2 });
    const all = { ...env, ...bindings };
    const attempt = async (address: string) => {
      const headers = { "CF-Connecting-IP": address };
      return [
        (await send("/v2", { headers }, all)).status,
        (await upgrade(all, token, headers)).status,
      ];
    };
    expect(await attempt("2001:db8:1:2::1")).toEqual([200, 101]);
    expect(await attempt("2001:db8:1:2:ffff::2")).toEqual([200, 101]);
    expect(await attempt("2001:DB8:1:2:3:4:5:6")).toEqual([429, 429]);
    expect(await attempt("2001:db8:1:3::1")).toEqual([200, 101]);
  });

  it("rejects HTTP requests before anything else happens", async () => {
    const { bindings } = createLimits({ HTTP_IP: 0 });
    const pull = vi.fn();
    const body = new ReadableStream({ pull }, { highWaterMark: 0 });
    for (const [path, init] of [
      ["/v2", {}],
      ["/v3", {}],
      ["/v3-protobuf", {}],
      ["/v2/pipeline", { method: "POST", body }],
      ["/v3-protobuf/cursor", { method: "POST", headers: { Authorization: `Bearer ${token}` } }],
    ] satisfies [string, RequestInit][]) {
      const only = onlyBindings({
        HTTP_IP_RATE_LIMITER: bindings.HTTP_IP_RATE_LIMITER,
        HTTP_IP_RATE_LIMIT_ENABLED: "true",
      });
      await expectError(await send(path, init, only), 429, "RATE_LIMITED");
    }
    expect(pull).not.toHaveBeenCalled();
  });

  it("rejects handshakes before anything else happens", async () => {
    const only = onlyBindings({
      WS_IP_RATE_LIMITER: createRateLimiter(0),
      WS_IP_RATE_LIMIT_ENABLED: "true",
    });
    for (const headers of [upgradeHeaders(), {}]) {
      const response = await send(`/${token}`, { headers }, only);
      expect(await response.clone().text()).not.toContain(token);
      await expectError(response, 429, "RATE_LIMITED");
    }
  });
});

describe("limits by database", () => {
  it("rejects requests before D1 or the Durable Object are used", async () => {
    const { bindings } = createLimits({ HTTP_DB: 0, WS_DB: 0 });
    const only = onlyBindings({ ...bindings, JWT_SECRET: env.JWT_SECRET });
    await expectError(await query(only), 429, "RATE_LIMITED");
    await expectError(await upgrade(only), 429, "RATE_LIMITED");
  });

  it("does not affect other databases", async () => {
    const { bindings } = createLimits({ HTTP_DB: 1, WS_DB: 1 });
    const all = { ...env, ...bindings };
    const other = await createToken(crypto.randomUUID());
    expect([(await query(all)).status, (await query(all)).status]).toEqual([200, 429]);
    expect([(await upgrade(all)).status, (await upgrade(all)).status]).toEqual([101, 429]);
    expect([(await query(all, other)).status, (await upgrade(all, other)).status]).toEqual([
      200, 101,
    ]);
  });

  it("does not count tokens that are not correctly signed", async () => {
    const { limiters, bindings } = createLimits({ HTTP_DB: 1, WS_DB: 1 });
    const all = { ...env, ...bindings };
    // The payload is genuine and names the database, but the signature is not.
    const forged = `${token.slice(0, token.lastIndexOf("."))}.${"A".repeat(43)}`;
    for (let i = 0; i < 3; i++) {
      await expectError(await query(all, forged), 401, "AUTH_JWT_INVALID");
      await expectError(await upgrade(all, forged), 401, "AUTH_JWT_INVALID");
    }
    expect([limiters.HTTP_DB.calls.size, limiters.WS_DB.calls.size]).toEqual([0, 0]);
    expect([(await query(all)).status, (await upgrade(all)).status]).toEqual([200, 101]);
  });
});

describe("independence of the limits", () => {
  it.each(NAMES)("disables only %s", async (disabled) => {
    const { limiters, bindings } = createLimits({ HTTP_IP: 0, HTTP_DB: 0, WS_IP: 0, WS_DB: 0 });
    for (const name of NAMES) {
      // Only the pair of the disabled limit matters here, and its partner must still be enforced.
      const flags = { [`${disabled}_RATE_LIMIT_ENABLED`]: "off" };
      const all = { ...env, ...bindings, ...flags };
      const response = await (name.startsWith("HTTP") ? query(all) : upgrade(all));
      expect(response.status, name).toBe(429);
    }
    expect(limiters[disabled].calls.size).toBe(0);
    const [transport] = disabled.split("_");
    const partner = NAMES.find((name) => name !== disabled && name.startsWith(`${transport}_`));
    expect(partner && limiters[partner].calls.size).toBe(1);
  });

  it("neither blocks HTTP nor open connections once handshakes are limited", async () => {
    for (const limits of [{ WS_IP: 1 }, { WS_DB: 1 }]) {
      const { limiters, bindings } = createLimits(limits);
      const all = { ...env, ...bindings };
      const client = await TestClient.connect(token, { bindings: all });
      expect(await client.hello(null)).toEqual({ type: "hello_ok" });
      await expectError(await upgrade(all), 429, "RATE_LIMITED");
      const before = callsByName(limiters);
      const limit = vi.spyOn(env.WS_DB_RATE_LIMITER as RateLimit, "limit");
      for (let i = 0; i < 50; i++) {
        expect(await client.execute("SELECT 1")).toMatchObject({ type: "response_ok" });
      }
      expect(await client.hello(await createToken(uuid))).toEqual({ type: "hello_ok" });
      expect(callsByName(limiters)).toEqual(before);
      expect(limit).not.toHaveBeenCalled();
      expect((await query(all)).status).toBe(200);
      client.socket.close(1000);
    }
  });

  it("does not block handshakes once HTTP is limited", async () => {
    const { bindings } = createLimits({ HTTP_IP: 0, HTTP_DB: 0 });
    const all = { ...env, ...bindings };
    expect((await query(all)).status).toBe(429);
    expect((await upgrade(all)).status).toBe(101);
  });

  it("exempts preflight requests, the redirect and the dashboard", async () => {
    const { limiters, bindings } = createLimits({ HTTP_IP: 0, HTTP_DB: 0, WS_IP: 0, WS_DB: 0 });
    const all = { ...env, ...bindings };
    expect((await send("/v2/pipeline", { method: "OPTIONS" }, all)).status).toBe(204);
    expect((await send(`/${token}`, { method: "OPTIONS" }, all)).status).toBe(204);
    expect((await send("/", {}, all)).status).toBe(302);
    expect((await send("/dashboard/graphql", {}, all)).status).toBe(405);
    expect(NAMES.every((name) => limiters[name].calls.size === 0)).toBe(true);
  });
});
