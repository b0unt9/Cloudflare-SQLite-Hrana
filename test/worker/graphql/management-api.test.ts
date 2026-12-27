import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticateHranaToken } from "../../../src/worker/auth/hrana-auth";
import { epochSeconds } from "../../../src/worker/auth/hrana-jwt";
import type { HranaDurableObject } from "../../../src/worker/durable-object/hrana-durable-object";
import type { Env } from "../../../src/worker/env";
import { handleRequest } from "../../../src/worker/router";
import { TestClient } from "../../support/web-socket";

// The router imports this module on demand. Compiling it takes seconds on a busy machine, which must
// not count towards the timeout of the first test that needs it.
await import("../../../src/worker/graphql/handler");

const DEVELOPMENT: Env = { ...env, ENVIRONMENT: "development", ACCESS_DEV_BYPASS: "true" };

interface GraphqlResult {
  // biome-ignore lint/suspicious/noExplicitAny: The shape of the data depends on the query.
  data: any;
  errors?: { message: string; extensions?: { code: string } }[];
}

async function post(body: string, bindings: Env = DEVELOPMENT): Promise<Response> {
  const request = new Request("http://localhost/dashboard/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return handleRequest(request, bindings, createExecutionContext());
}

async function run(query: string, variables: object = {}, bindings?: Env): Promise<GraphqlResult> {
  const response = await post(JSON.stringify({ query, variables }), bindings);
  expect(response.status).toBe(200);
  return response.json();
}

/** Runs an operation that must succeed and returns its data. */
async function execute(query: string, variables: object = {}, bindings?: Env) {
  const { data, errors } = await run(query, variables, bindings);
  expect(errors).toBeUndefined();
  return data;
}

async function expectCode(query: string, variables: object, code: string, bindings?: Env) {
  const { errors } = await run(query, variables, bindings);
  expect(errors?.[0]?.extensions?.code).toBe(code);
}

const CREATE_DATABASE = `mutation ($input: CreateDatabaseInput!) {
  createDatabase(input: $input) { uuid name locationHint sizeBytes createdAt }
}`;
const CREATE_TOKEN = `mutation ($input: CreateApiTokenInput!) {
  createApiToken(input: $input) { jwt warning apiToken { jti name rw status expiresAt databaseName } }
}`;
const ROTATE = `mutation ($jti: ID!, $grace: Int!) {
  rotateApiToken(jti: $jti, gracePeriodSeconds: $grace) {
    jwt warning apiToken { jti name rw status expiresAt replacesJti }
  }
}`;
const REVOKE = `mutation ($jti: ID!) {
  revokeApiToken(jti: $jti) { warning apiToken { status revokedAt } }
}`;
const TOKENS = `query ($filter: ApiTokenFilter, $limit: Int, $offset: Int) {
  apiTokens(filter: $filter, limit: $limit, offset: $offset) {
    totalCount items { jti name status expiresAt replacedByJti }
  }
}`;

const createDatabase = async (name = "main"): Promise<string> =>
  (await execute(CREATE_DATABASE, { input: { name } })).createDatabase.uuid;

const createToken = async (databaseUuid: string, input: object = {}) =>
  (await execute(CREATE_TOKEN, { input: { databaseUuid, name: "key", rw: true, ...input } }))
    .createApiToken;

const findToken = async (jti: string) =>
  (await execute(TOKENS, { filter: { search: jti } })).apiTokens.items[0];

const stubOf = (uuid: string) => env.HRANA_DO.getByName(uuid);

/** Bindings whose D1 database becomes unavailable as soon as it is asked to run a given query. */
function failingFrom(pattern: RegExp): Env {
  const { METADATA_DB: db } = env;
  let isDown = false;
  return {
    ...DEVELOPMENT,
    METADATA_DB: {
      prepare(sql: string) {
        isDown ||= pattern.test(sql);
        if (isDown) throw new Error("D1 is unavailable");
        return db.prepare(sql);
      },
      async batch(statements: D1PreparedStatement[]) {
        const results = await db.batch(statements);
        isDown = true;
        return results;
      },
    } as unknown as D1Database,
  };
}

/** Bindings whose Durable Objects are unreachable. */
const OFFLINE: Env = {
  ...DEVELOPMENT,
  HRANA_DO: {
    getByName: () => {
      throw new Error("The Durable Object is overloaded");
    },
  } as unknown as Env["HRANA_DO"],
};

async function connect(jwt: string): Promise<TestClient> {
  const client = await TestClient.connect(jwt);
  expect(await client.hello(jwt)).toEqual({ type: "hello_ok" });
  return client;
}

beforeEach(() => {
  // Simulated failures are logged on purpose.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("requests", () => {
  it("rejects malformed bodies", async () => {
    for (const body of ["{", "[]", "{}", '{"query":"{ summary }","variables":[]}']) {
      expect((await post(body)).status).toBe(400);
    }
    expect((await post(" ".repeat(300_000))).status).toBe(413);
  });

  it("reports mistakes in the query and prevents caching", async () => {
    const response = await post(JSON.stringify({ query: "{ nonsense }" }));
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const { errors } = (await response.json()) as GraphqlResult;
    expect(errors?.[0]?.message).toContain("nonsense");
  });

  it("completes an operation even if the client disconnects", async () => {
    const pending: Promise<unknown>[] = [];
    const request = new Request("http://localhost/dashboard/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: CREATE_DATABASE, variables: { input: { name: "main" } } }),
    });
    const response = handleRequest(request, DEVELOPMENT, {
      waitUntil: (promise) => pending.push(promise),
    });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await pending[0];
    expect(await env.METADATA_DB.prepare("SELECT name FROM databases").first("name")).toBe("main");
    expect((await response).status).toBe(200);
  });

  it("hides the details of unexpected errors", async () => {
    const broken = {
      ...DEVELOPMENT,
      METADATA_DB: {
        prepare: () => {
          throw new Error("secret detail");
        },
      } as unknown as D1Database,
    };
    const { errors } = await run("{ summary { databaseCount } }", {}, broken);
    expect(errors).toMatchObject([
      { message: "Internal server error", extensions: { code: "INTERNAL_ERROR" } },
    ]);
  });
});

describe("databases", () => {
  it("creates, finds and summarizes databases", async () => {
    const input = { name: "  주문 🌍 ", locationHint: "APAC_NE" };
    const { createDatabase: created } = await execute(CREATE_DATABASE, { input });
    expect(created).toMatchObject({ name: "주문 🌍", locationHint: "APAC_NE" });
    expect(created.sizeBytes).toBeGreaterThan(0);
    const hint = await env.METADATA_DB.prepare("SELECT location_hint FROM databases").first();
    expect(hint).toEqual({ location_hint: "apac-ne" });

    await createToken(created.uuid);
    await createDatabase("Analytics");
    const list =
      "query ($search: String) { databases(search: $search) { totalCount items { name usableApiTokenCount } } }";
    expect((await execute(list, { search: "문" })).databases).toEqual({
      totalCount: 1,
      items: [{ name: "주문 🌍", usableApiTokenCount: 1 }],
    });
    expect((await execute(list, { search: "analytics" })).databases.totalCount).toBe(1);
    expect((await execute(list, { search: created.uuid })).databases.totalCount).toBe(1);
    expect((await execute(list, { search: "%" })).databases.totalCount).toBe(0);
    const { summary } = await execute(
      "{ summary { databaseCount totalSizeBytes usableApiTokenCount } }",
    );
    expect(summary).toMatchObject({ databaseCount: 2, usableApiTokenCount: 1 });
    expect(summary.totalSizeBytes).toBeGreaterThan(0);
  });

  it("rejects invalid and duplicate names", async () => {
    for (const name of ["", "   ", "a\nb", "x".repeat(65)]) {
      await expectCode(CREATE_DATABASE, { input: { name } }, "INVALID_INPUT");
    }
    await createDatabase("🌍".repeat(64));
    await createDatabase("same");
    await expectCode(CREATE_DATABASE, { input: { name: "same" } }, "CONFLICT");
  });

  it("creates a usable database even if its Durable Object cannot be reached", async () => {
    const data = await execute(CREATE_DATABASE, { input: { name: "offline" } }, OFFLINE);
    expect(data.createDatabase).toMatchObject({ name: "offline", sizeBytes: 0 });
  });

  const SIZES =
    "query ($refresh: Boolean!) { databases(refreshSizes: $refresh) { totalCount items { sizeBytes } } }";
  const insertDatabases = (count: number) =>
    env.METADATA_DB.batch(
      Array.from({ length: count }, (_, i) =>
        env.METADATA_DB.prepare(
          "INSERT INTO databases (uuid, name, size_bytes, created_at, updated_at) VALUES (?, ?, 7, 1, 1)",
        ).bind(crypto.randomUUID(), `db ${i}`),
      ),
    );

  it("reads current sizes of a small fleet and caches them", async () => {
    await insertDatabases(3);
    const { databases } = await execute(SIZES, { refresh: false });
    expect(databases.items.every((item: { sizeBytes: number }) => item.sizeBytes !== 7)).toBe(true);
    const cached = await env.METADATA_DB.prepare(
      "SELECT count(*) AS n FROM databases WHERE size_bytes = 7",
    ).first("n");
    expect(cached).toBe(0);
  });

  it("does not wake the Durable Objects of a large fleet unless asked to", async () => {
    await insertDatabases(21);
    const getByName = vi.fn(() => ({ getDatabaseSize: async () => 9 }));
    const bindings = { ...DEVELOPMENT, HRANA_DO: { getByName } as unknown as Env["HRANA_DO"] };
    const cached = await execute(SIZES, { refresh: false }, bindings);
    expect(getByName).not.toHaveBeenCalled();
    expect(cached.databases.items[0].sizeBytes).toBe(7);
    const refreshed = await execute(SIZES, { refresh: true }, bindings);
    expect(getByName).toHaveBeenCalledTimes(21);
    expect(refreshed.databases.items[0].sizeBytes).toBe(9);
  });

  it("wakes no Durable Objects if the query does not select the size", async () => {
    await insertDatabases(1);
    const getByName = vi.fn();
    const bindings = { ...DEVELOPMENT, HRANA_DO: { getByName } as unknown as Env["HRANA_DO"] };
    await execute("{ databases { items { uuid name } } }", {}, bindings);
    expect(getByName).not.toHaveBeenCalled();
  });

  it("limits the number of concurrent size queries", async () => {
    await insertDatabases(20);
    let active = 0;
    let highest = 0;
    const getDatabaseSize = async () => {
      highest = Math.max(highest, ++active);
      await scheduler.wait(2);
      active--;
      return 9;
    };
    const bindings = {
      ...DEVELOPMENT,
      HRANA_DO: { getByName: () => ({ getDatabaseSize }) } as unknown as Env["HRANA_DO"],
    };
    await execute(SIZES, { refresh: false }, bindings);
    expect(highest).toBe(5);
  });

  it("shows the cached size if the current one cannot be read", async () => {
    await insertDatabases(1);
    const { databases } = await execute(SIZES, { refresh: false }, OFFLINE);
    expect(databases.items).toEqual([{ sizeBytes: 7 }]);
  });

  it("rejects invalid pages", async () => {
    for (const args of ["limit: 0", "limit: 101", "offset: -1"]) {
      await expectCode(`{ databases(${args}) { totalCount } }`, {}, "INVALID_INPUT");
    }
    const { errors } = await run("{ databases(offset: null) { totalCount } }");
    expect(errors?.[0]?.message).toContain("null");
  });

  it("resets a database", async () => {
    const uuid = await createDatabase();
    const { jwt } = await createToken(uuid);
    const client = await connect(jwt);
    await client.execute("CREATE TABLE t AS SELECT zeroblob(500000)");
    const detail = "query ($uuid: ID!) { database(uuid: $uuid) { sizeBytes } }";
    const before = (await execute(detail, { uuid })).database.sizeBytes;
    expect(before).toBeGreaterThan(500_000);
    const reset = "mutation ($uuid: ID!) { resetDatabase(uuid: $uuid) { sizeBytes } }";
    expect((await execute(reset, { uuid })).resetDatabase.sizeBytes).toBeLessThan(before);
    expect((await client.closed).code).toBe(1012);
    await expectCode(reset, { uuid: "missing" }, "NOT_FOUND");
  });

  it("deletes a database with its tokens and contents", async () => {
    const uuid = await createDatabase();
    const { jwt } = await createToken(uuid);
    const client = await connect(jwt);
    await client.execute("CREATE TABLE t (a)");
    const remove = "mutation ($uuid: ID!) { deleteDatabase(uuid: $uuid) { uuid warning } }";
    expect((await execute(remove, { uuid })).deleteDatabase).toEqual({ uuid, warning: null });
    expect((await client.closed).code).toBe(1008);
    await expect(authenticateHranaToken(env, jwt)).rejects.toThrow(/no longer active/);
    const lookup = "query ($uuid: ID!) { database(uuid: $uuid) { uuid } }";
    expect((await execute(lookup, { uuid })).database).toBeNull();
    await expectCode(remove, { uuid }, "NOT_FOUND");

    const orphan = await createDatabase();
    const { deleteDatabase } = await execute(remove, { uuid: orphan }, OFFLINE);
    expect(deleteDatabase.warning).toContain(orphan);
  });
});

describe("API tokens", () => {
  it("creates working tokens", async () => {
    const uuid = await createDatabase("shop");
    const { jwt, apiToken } = await createToken(uuid, {
      name: "읽기",
      rw: false,
      expiresInSeconds: 60,
    });
    expect(apiToken).toMatchObject({
      name: "읽기",
      rw: false,
      status: "ACTIVE",
      databaseName: "shop",
    });
    const auth = await authenticateHranaToken(env, jwt, uuid);
    expect(auth).toMatchObject({ jti: apiToken.jti, rw: false, expiresAt: apiToken.expiresAt });
    expect((await createToken(uuid)).apiToken.expiresAt).toBeNull();
  });

  it("rejects invalid input", async () => {
    const databaseUuid = await createDatabase();
    const input = { databaseUuid, name: "key", rw: true };
    await expectCode(CREATE_TOKEN, { input: { ...input, name: "" } }, "INVALID_INPUT");
    await expectCode(CREATE_TOKEN, { input: { ...input, expiresInSeconds: 59 } }, "INVALID_INPUT");
    await expectCode(CREATE_TOKEN, { input: { ...input, databaseUuid: "x" } }, "NOT_FOUND");
    const { errors } = await run(CREATE_TOKEN, { input: { ...input, expiresInSeconds: 1.5 } });
    expect(errors?.[0]?.message).toContain("SafeInt");
    const literal = `mutation {
      createApiToken(input: { databaseUuid: "x", name: "k", rw: true, expiresInSeconds: "60" }) { jwt }
    }`;
    expect((await run(literal)).errors?.[0]?.message).toContain("SafeInt");
    const weak = { ...DEVELOPMENT, JWT_SECRET: "short" };
    await expectCode(CREATE_TOKEN, { input }, "AUTH_MISCONFIGURED", weak);
    expect((await execute(TOKENS)).apiTokens.totalCount).toBe(0);
  });

  it("filters and pages through the tokens of all databases", async () => {
    const [first, second] = [await createDatabase("one"), await createDatabase("two")];
    const active = await createToken(first, { name: "Активный" });
    const readOnly = await createToken(second, { name: "reader", rw: false });
    const revoked = await createToken(second, { name: "old" });
    await execute(REVOKE, { jti: revoked.apiToken.jti });
    const expired = await createToken(first, { name: "expired" });
    await env.METADATA_DB.prepare("UPDATE api_tokens SET expires_at = 5 WHERE jti = ?")
      .bind(expired.apiToken.jti)
      .run();
    const rotating = await createToken(first, { name: "rotating" });
    await execute(ROTATE, { jti: rotating.apiToken.jti, grace: 3600 });

    const names = async (variables: object) =>
      (await execute(TOKENS, variables)).apiTokens.items.map((item: { name: string }) => item.name);
    expect(await names({ filter: { databaseUuid: second } })).toEqual(["old", "reader"]);
    expect(await names({ filter: { rw: false } })).toEqual(["reader"]);
    expect(await names({ filter: { status: "REVOKED" } })).toEqual(["old"]);
    expect(await names({ filter: { status: "EXPIRED" } })).toEqual(["expired"]);
    expect(await names({ filter: { status: "ROTATING" } })).toEqual(["rotating"]);
    expect(await names({ filter: { status: "ACTIVE", databaseUuid: first } })).toEqual([
      "rotating",
      "Активный",
    ]);
    expect(await names({ filter: { search: "READ" } })).toEqual(["reader"]);
    expect(await names({ filter: { search: active.apiToken.jti.slice(0, 13) } })).toEqual([
      "Активный",
    ]);
    expect(await names({ limit: 2, offset: 4 })).toEqual(["reader", "Активный"]);
    expect((await execute(TOKENS, { limit: 1 })).apiTokens.totalCount).toBe(6);
    expect(readOnly.warning).toBeNull();
  });

  it("rotates a token immediately", async () => {
    const uuid = await createDatabase();
    const old = await createToken(uuid, { name: "deploy" });
    const client = await connect(old.jwt);
    const { rotateApiToken: rotated } = await execute(ROTATE, { jti: old.apiToken.jti, grace: 0 });
    expect(rotated).toMatchObject({
      warning: null,
      apiToken: { name: "deploy", rw: true, status: "ACTIVE", replacesJti: old.apiToken.jti },
    });
    expect((await client.closed).code).toBe(1008);
    await expect(authenticateHranaToken(env, old.jwt)).rejects.toThrow(/no longer active/);
    await expect(authenticateHranaToken(env, rotated.jwt)).resolves.toBeDefined();
    expect(await findToken(old.apiToken.jti)).toMatchObject({
      status: "REVOKED",
      replacedByJti: rotated.apiToken.jti,
    });
    await expectCode(ROTATE, { jti: old.apiToken.jti, grace: 0 }, "CONFLICT");
  });

  it("keeps the old token usable during the grace period", async () => {
    const uuid = await createDatabase();
    const old = await createToken(uuid);
    const client = await connect(old.jwt);
    const before = epochSeconds();
    const { rotateApiToken: rotated } = await execute(ROTATE, {
      jti: old.apiToken.jti,
      grace: 300,
    });
    const { status, expiresAt } = await findToken(old.apiToken.jti);
    expect(status).toBe("ROTATING");
    expect(expiresAt - before).toBeGreaterThanOrEqual(300);
    expect(expiresAt - before).toBeLessThan(310);
    for (const jwt of [old.jwt, rotated.jwt]) {
      await expect(authenticateHranaToken(env, jwt)).resolves.toBeDefined();
    }
    expect(await client.execute("SELECT 1")).toMatchObject({ type: "response_ok" });
    const attachments = await runInDurableObject(stubOf(uuid), (_instance, state) =>
      state.getWebSockets().map((ws) => ws.deserializeAttachment()),
    );
    expect(attachments).toMatchObject([{ auth: { expiresAt } }]);
    await expectCode(ROTATE, { jti: old.apiToken.jti, grace: 300 }, "CONFLICT");
    client.socket.close(1000);
  });

  it("never extends the lifetime of the old token and gives the new one the same lifetime", async () => {
    const uuid = await createDatabase();
    const old = await createToken(uuid, { expiresInSeconds: 600 });
    const rotated = (await execute(ROTATE, { jti: old.apiToken.jti, grace: 604_800 }))
      .rotateApiToken;
    expect((await findToken(old.apiToken.jti)).expiresAt).toBe(old.apiToken.expiresAt);
    expect(rotated.apiToken.expiresAt - epochSeconds()).toBeGreaterThan(590);
  });

  it("allows only one of several concurrent rotations", async () => {
    const { apiToken } = await createToken(await createDatabase());
    const results = await Promise.all(
      Array.from({ length: 5 }, () => run(ROTATE, { jti: apiToken.jti, grace: 3600 })),
    );
    expect(results.filter(({ errors }) => errors === undefined)).toHaveLength(1);
    expect((await execute(TOKENS)).apiTokens.totalCount).toBe(2);
  });

  it("returns the new token even if open connections cannot be notified", async () => {
    const { apiToken } = await createToken(await createDatabase());
    const { rotateApiToken: rotated } = await execute(
      ROTATE,
      { jti: apiToken.jti, grace: 0 },
      OFFLINE,
    );
    expect(rotated.warning).toContain("could not be notified");
    await expect(authenticateHranaToken(env, rotated.jwt)).resolves.toBeDefined();
  });

  it("returns a new token even if D1 fails right after storing it", async () => {
    const databaseUuid = await createDatabase("shop");
    const input = { databaseUuid, name: "key", rw: false, expiresInSeconds: 600 };
    const { createApiToken: created } = await execute(
      CREATE_TOKEN,
      { input },
      failingFrom(/^\s*SELECT/),
    );
    await expect(authenticateHranaToken(env, created.jwt)).resolves.toMatchObject({ rw: false });
    expect(created.apiToken).toMatchObject({ status: "ACTIVE", databaseName: "shop" });

    const { jti } = created.apiToken;
    // `failingFrom()` lets the rotation read the old token and fails after its transaction.
    const { rotateApiToken: rotated } = await execute(ROTATE, { jti, grace: 0 }, failingFrom(/^$/));
    await expect(authenticateHranaToken(env, rotated.jwt)).resolves.toMatchObject({ rw: false });
    const stored = await findToken(rotated.apiToken.jti);
    expect(rotated.apiToken).toMatchObject({
      name: "key",
      status: stored.status,
      expiresAt: stored.expiresAt,
      replacesJti: jti,
    });
  });

  it("retries a transient failure without a warning", async () => {
    const { apiToken } = await createToken(await createDatabase());
    let attempts = 0;
    const flaky = {
      ...DEVELOPMENT,
      HRANA_DO: {
        getByName(name: string) {
          if (++attempts < 3) throw new Error("Network connection lost");
          return stubOf(name);
        },
      } as unknown as Env["HRANA_DO"],
    };
    const { rotateApiToken } = await execute(ROTATE, { jti: apiToken.jti, grace: 0 }, flaky);
    expect([rotateApiToken.warning, attempts]).toEqual([null, 3]);
  });

  it("rejects unsupported grace periods and unknown tokens", async () => {
    await expectCode(ROTATE, { jti: "x", grace: 42 }, "INVALID_INPUT");
    await expectCode(ROTATE, { jti: "x", grace: 0 }, "NOT_FOUND");
    await expectCode(REVOKE, { jti: "x" }, "NOT_FOUND");
  });

  it("revokes a token and repeats the notification on request", async () => {
    const uuid = await createDatabase();
    const { jwt, apiToken } = await createToken(uuid);
    const client = await connect(jwt);
    const failed = (await execute(REVOKE, { jti: apiToken.jti }, OFFLINE)).revokeApiToken;
    expect(failed).toMatchObject({ apiToken: { status: "REVOKED" } });
    expect(failed.warning).toContain("Revoke it again");
    const { revokeApiToken } = await execute(REVOKE, { jti: apiToken.jti });
    expect(revokeApiToken).toEqual({ warning: null, apiToken: failed.apiToken });
    expect((await client.closed).code).toBe(1008);
  });
});

describe("point-in-time recovery", () => {
  const RESTORE = `mutation ($input: RestoreDatabaseInput!) {
    restoreDatabasePitr(input: $input) { undoBookmark warning database { lastUndoBookmark } }
  }`;
  const UNDO = `mutation ($uuid: ID!) {
    undoDatabasePitr(databaseUuid: $uuid) { undoBookmark warning database { lastUndoBookmark } }
  }`;

  /** Replaces the platform methods, which local storage does not implement. */
  async function enableRestore(uuid: string) {
    await runInDurableObject(stubOf(uuid), (_instance: HranaDurableObject, { storage }) => {
      Object.assign(storage, {
        getBookmarkForTime: async (time: number) => `at-${time}`,
        onNextSessionRestoreBookmark: async (bookmark: string) => `undo-${bookmark}`,
      });
    });
  }

  it("restores a bookmark or time, restarts the database, and can undo it", async () => {
    const uuid = await createDatabase();
    const { jwt } = await createToken(uuid);
    const client = await connect(jwt);
    await enableRestore(uuid);
    const restored = await execute(RESTORE, { input: { databaseUuid: uuid, bookmark: "b1" } });
    expect(restored.restoreDatabasePitr).toEqual({
      undoBookmark: "undo-b1",
      warning: null,
      database: { lastUndoBookmark: "undo-b1" },
    });
    expect(await client.closed).toMatchObject({ code: 1012 });

    await enableRestore(uuid);
    const undone = await execute(UNDO, { uuid });
    expect(undone.undoDatabasePitr.undoBookmark).toBe("undo-undo-b1");

    await enableRestore(uuid);
    const timestamp = epochSeconds();
    const byTime = await execute(RESTORE, { input: { databaseUuid: uuid, timestamp } });
    expect(byTime.restoreDatabasePitr.undoBookmark).toBe(`undo-at-${timestamp * 1000}`);
  });

  it("restarts the database and returns the bookmark even if D1 fails", async () => {
    const uuid = await createDatabase();
    const { jwt } = await createToken(uuid);
    const client = await connect(jwt);
    await enableRestore(uuid);
    const input = { databaseUuid: uuid, bookmark: "b1" };
    const { restoreDatabasePitr } = await execute(
      RESTORE,
      { input },
      failingFrom(/last_undo_bookmark =/),
    );
    expect(restoreDatabasePitr).toMatchObject({
      undoBookmark: "undo-b1",
      warning: expect.stringContaining("could not be stored"),
      database: { lastUndoBookmark: null },
    });
    expect(await client.closed).toMatchObject({ code: 1012 });
  });

  it("retries the restart, because the restoration would otherwise remain scheduled", async () => {
    const uuid = await createDatabase();
    let attempts = 0;
    const restart = async () => {
      throw new Error(++attempts < 3 ? "Network connection lost" : "The database is restarting");
    };
    const stub = { prepareRestore: async () => "undo", restart };
    const flaky = {
      ...DEVELOPMENT,
      HRANA_DO: { getByName: () => stub } as unknown as Env["HRANA_DO"],
    };
    const input = { databaseUuid: uuid, bookmark: "b1" };
    const { restoreDatabasePitr } = await execute(RESTORE, { input }, flaky);
    expect([restoreDatabasePitr.warning, attempts]).toEqual([null, 3]);
  });

  it("explains why a restoration is not possible", async () => {
    const databaseUuid = await createDatabase();
    const now = epochSeconds();
    for (const target of [
      {},
      { timestamp: now, bookmark: "b" },
      { timestamp: now + 100 },
      { timestamp: now - 31 * 86_400 },
      { timestamp: now - 86_400 },
    ]) {
      await expectCode(RESTORE, { input: { databaseUuid, ...target } }, "INVALID_INPUT");
    }
    await expectCode(RESTORE, { input: { databaseUuid: "x", bookmark: "b" } }, "NOT_FOUND");
    await expectCode(RESTORE, { input: { databaseUuid, bookmark: "b" } }, "PITR_FAILED");
    await expectCode(UNDO, { uuid: databaseUuid }, "CONFLICT");
  });
});
