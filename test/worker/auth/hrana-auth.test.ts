import { env } from "cloudflare:workers";
import { SignJWT, UnsecuredJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { authenticateHranaToken } from "../../../src/worker/auth/hrana-auth";
import { type HranaJwtClaims, signHranaJwt } from "../../../src/worker/auth/hrana-jwt";
import { expectHranaError } from "../../support/hrana-error";

const NOW = 1_800_000_000;
const SECRET = env.JWT_SECRET;
const DB_1 = "00000000-0000-4000-8000-000000000001";
const DB_2 = "00000000-0000-4000-8000-000000000002";
const CLAIMS: HranaJwtClaims = { jti: "t1", db_uuid: DB_1, rw: true, iat: NOW, exp: NOW + 100 };

interface TokenRow {
  rw?: number;
  expiresAt?: number | null;
  revokedAt?: number | null;
}

async function seed({ rw = 1, expiresAt = null, revokedAt = null }: TokenRow = {}) {
  await env.METADATA_DB.batch([
    env.METADATA_DB.prepare(
      "INSERT INTO databases (uuid, name, created_at, updated_at) VALUES (?, 'one', 1, 1)",
    ).bind(DB_1),
    env.METADATA_DB.prepare(
      "INSERT INTO api_tokens (jti, database_uuid, name, rw, expires_at, revoked_at, created_at) VALUES ('t1', ?, 'key', ?, ?, ?, 1)",
    ).bind(DB_1, rw, expiresAt, revokedAt),
  ]);
}

const authenticate = async (claims: HranaJwtClaims = CLAIMS, uuid?: string) =>
  authenticateHranaToken(env, await signHranaJwt(claims, SECRET), uuid, NOW);

describe("authenticateHranaToken", () => {
  it("accepts an active token", async () => {
    await seed();
    expect(await authenticate(CLAIMS, DB_1)).toEqual({
      jti: "t1",
      databaseUuid: DB_1,
      rw: true,
      expiresAt: NOW + 100,
    });
  });

  it("uses the earlier of the JWT and D1 expiry times", async () => {
    await seed({ expiresAt: NOW + 5 });
    expect((await authenticate()).expiresAt).toBe(NOW + 5);
  });

  it("accepts a token that never expires", async () => {
    await seed();
    const { exp: _exp, ...claims } = CLAIMS;
    expect((await authenticate(claims)).expiresAt).toBeNull();
  });

  it("denies writes if either the JWT or D1 does", async () => {
    await seed({ rw: 0 });
    expect((await authenticate()).rw).toBe(false);
    await env.METADATA_DB.prepare("UPDATE api_tokens SET rw = 1").run();
    expect((await authenticate({ ...CLAIMS, rw: false })).rw).toBe(false);
  });

  it.each([
    ["revoked", { revokedAt: NOW - 1 }],
    ["expired in D1", { expiresAt: NOW }],
  ])("rejects a token that is %s", async (_label, row) => {
    await seed(row);
    await expectHranaError(() => authenticate(), "AUTH_TOKEN_INACTIVE");
  });

  it("rejects a token whose database no longer exists", async () => {
    await expectHranaError(() => authenticate(), "AUTH_TOKEN_INACTIVE");
  });

  it("rejects bad tokens without querying D1", async () => {
    const prepare = vi.fn();
    const spyEnv = { JWT_SECRET: SECRET, METADATA_DB: { prepare } as unknown as D1Database };
    const attempt = (token: string, uuid?: string) => () =>
      authenticateHranaToken(spyEnv, token, uuid, NOW);

    const valid = await signHranaJwt(CLAIMS, SECRET);
    const [header, , signature] = valid.split(".");
    const forgedPayload = btoa(JSON.stringify({ ...CLAIMS, db_uuid: DB_2 })).replace(/=+$/, "");
    const wrongAlgorithm = await new SignJWT({ ...CLAIMS })
      .setProtectedHeader({ alg: "HS512" })
      .sign(new TextEncoder().encode(SECRET.repeat(2)));

    await expectHranaError(attempt("not-a-jwt"), "AUTH_JWT_INVALID");
    await expectHranaError(attempt(`${header}.${forgedPayload}.${signature}`), "AUTH_JWT_INVALID");
    await expectHranaError(attempt(await signHranaJwt(CLAIMS, "x".repeat(32))), "AUTH_JWT_INVALID");
    await expectHranaError(attempt(new UnsecuredJWT({ ...CLAIMS }).encode()), "AUTH_JWT_INVALID");
    await expectHranaError(attempt(wrongAlgorithm), "AUTH_JWT_INVALID");
    await expectHranaError(attempt(valid, DB_2), "AUTH_JWT_INVALID");
    const expired = await signHranaJwt({ ...CLAIMS, exp: NOW }, SECRET);
    await expectHranaError(attempt(expired), "AUTH_JWT_EXPIRED");
    const badClaims = { ...CLAIMS, rw: "true" } as unknown as HranaJwtClaims;
    await expectHranaError(attempt(await signHranaJwt(badClaims, SECRET)), "AUTH_JWT_INVALID");

    const badUuid = await signHranaJwt({ ...CLAIMS, db_uuid: "../other" }, SECRET);
    await expectHranaError(attempt(badUuid), "AUTH_JWT_INVALID");

    expect(prepare).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "x".repeat(31)])("refuses the weak secret %j", async (secret) => {
    await expectHranaError(() => signHranaJwt(CLAIMS, secret), "AUTH_MISCONFIGURED");
    const token = await signHranaJwt(CLAIMS, SECRET);
    const weakEnv = { METADATA_DB: env.METADATA_DB, JWT_SECRET: secret ?? "" };
    await expectHranaError(() => authenticateHranaToken(weakEnv, token), "AUTH_MISCONFIGURED");
  });

  it("measures the secret in bytes rather than characters", async () => {
    // Eleven three-byte characters are 33 bytes.
    await expect(signHranaJwt(CLAIMS, "한".repeat(11))).resolves.toEqual(expect.any(String));
  });
});
