import { createTestHarness } from "wrangler";
import { epochSeconds, signHranaJwt } from "../../src/worker/auth/hrana-jwt";
import type { Env } from "../../src/worker/env";

const JWT_SECRET = "end-to-end-secret-that-is-at-least-32-bytes";

/** An API token together with the operations that the dashboard performs on it. */
export interface TestToken {
  readonly jwt: string;
  /** URL of the WebSocket endpoint, which contains the token. */
  readonly webSocketUrl: string;
  /** Revokes the token in D1 and in the Durable Object. */
  revoke(): Promise<void>;
  /** Shortens the lifetime of the token in D1 and in the Durable Object. */
  expireIn(seconds: number): Promise<void>;
}

/** A database on the test server. */
export interface TestDatabase {
  readonly uuid: string;
  readonly httpUrl: string;
  createToken(options?: { rw?: boolean }): Promise<TestToken>;
  /** Removes the Durable Object from memory while its WebSocket connections stay open. */
  hibernate(): Promise<void>;
}

/** All tests connect from the same address, which would soon exceed the limits. */
const NO_ADDRESS_LIMITS = {
  HTTP_IP_RATE_LIMIT_ENABLED: "false",
  WS_IP_RATE_LIMIT_ENABLED: "false",
};

/**
 * Starts the complete Worker on a local port.
 *
 * @param vars - Variables that replace those in `wrangler.jsonc`.
 */
export async function startServer(vars: Record<string, string> = NO_ADDRESS_LIMITS) {
  const harness = createTestHarness({
    workers: [{ configPath: "./wrangler.jsonc", vars, secrets: { JWT_SECRET } }],
  });
  const { url } = await harness.listen();
  const worker = harness.getWorker<Env>();
  await worker.applyD1Migrations("METADATA_DB");
  const env = await worker.getEnv();

  async function createDatabase(): Promise<TestDatabase> {
    const uuid = crypto.randomUUID();
    const stub = () => env.HRANA_DO.getByName(uuid);
    await env.METADATA_DB.prepare(
      "INSERT INTO databases (uuid, name, created_at, updated_at) VALUES (?1, ?1, 1, 1)",
    )
      .bind(uuid)
      .run();

    return {
      uuid,
      httpUrl: `http://${url.host}`,
      async createToken({ rw = true } = {}) {
        const jti = crypto.randomUUID();
        const update = (column: "revoked_at" | "expires_at", value: number) =>
          env.METADATA_DB.prepare(`UPDATE api_tokens SET ${column} = ? WHERE jti = ?`)
            .bind(value, jti)
            .run();
        await env.METADATA_DB.prepare(
          "INSERT INTO api_tokens (jti, database_uuid, name, rw, created_at) VALUES (?, ?, 'key', ?, 1)",
        )
          .bind(jti, uuid, rw ? 1 : 0)
          .run();
        const claims = { jti, db_uuid: uuid, rw, iat: epochSeconds() };
        const jwt = await signHranaJwt(claims, JWT_SECRET);
        return {
          jwt,
          webSocketUrl: `ws://${url.host}/${jwt}`,
          async revoke() {
            await update("revoked_at", epochSeconds());
            await stub().revokeToken(jti);
          },
          async expireIn(seconds) {
            const expiresAt = epochSeconds() + seconds;
            await update("expires_at", expiresAt);
            await stub().updateTokenExpiry(jti, expiresAt);
          },
        };
      },
      hibernate: () =>
        worker.evictDurableObject("HRANA_DO", { name: uuid, webSockets: "hibernate" }),
    };
  }

  return { createDatabase, close: () => harness.close() };
}

export type TestServer = Awaited<ReturnType<typeof startServer>>;
