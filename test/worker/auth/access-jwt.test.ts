import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyAccessRequest } from "../../../src/worker/auth/access-jwt";
import { expectHranaError } from "../../support/hrana-error";

const TEAM = "example.cloudflareaccess.com";
const AUD = "audience-tag";
const ENV = { ENVIRONMENT: "production", ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let trusted: KeyPair;
let untrusted: KeyPair;
let jwks: string;

beforeAll(async () => {
  trusted = await generateKeyPair("RS256", { extractable: true });
  untrusted = await generateKeyPair("RS256", { extractable: true });
  jwks = JSON.stringify({
    keys: [{ ...(await exportJWK(trusted.publicKey)), kid: "k1", alg: "RS256", use: "sig" }],
  });
});

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    expect(String(input)).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
    return new Response(jwks, { headers: { "Content-Type": "application/json" } });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface AssertionOptions {
  issuer?: string;
  audience?: string;
  expiresIn?: number | null;
  signer?: "trusted" | "untrusted";
}

async function assertion(options: AssertionOptions = {}): Promise<string> {
  const { issuer = `https://${TEAM}`, audience = AUD, expiresIn = 60 } = options;
  const jwt = new SignJWT({ email: "user@example.com" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(issuer)
    .setAudience(audience);
  if (expiresIn !== null) jwt.setExpirationTime(Math.floor(Date.now() / 1000) + expiresIn);
  return jwt.sign((options.signer === "untrusted" ? untrusted : trusted).privateKey);
}

function request(token?: string, host = "db.example.com"): Request {
  return new Request(`https://${host}/dashboard/graphql`, {
    method: "POST",
    headers: token === undefined ? {} : { "Cf-Access-Jwt-Assertion": token },
  });
}

describe("verifyAccessRequest", () => {
  it.each([TEAM, `https://${TEAM}`, `https://${TEAM}/`])(
    "accepts a valid assertion for the team domain %s",
    async (domain) => {
      const env = { ...ENV, ACCESS_TEAM_DOMAIN: domain };
      await expect(verifyAccessRequest(request(await assertion()), env)).resolves.toBeUndefined();
    },
  );

  it("rejects a request without an assertion", async () => {
    await expectHranaError(() => verifyAccessRequest(request(), ENV), "ACCESS_DENIED");
  });

  it.each<[string, AssertionOptions]>([
    ["another audience", { audience: "other" }],
    ["another issuer", { issuer: "https://evil.cloudflareaccess.com" }],
    ["a past expiry", { expiresIn: -60 }],
    ["no expiry", { expiresIn: null }],
    ["an untrusted key", { signer: "untrusted" }],
  ])("rejects an assertion with %s", async (_label, options) => {
    const token = await assertion(options);
    await expectHranaError(() => verifyAccessRequest(request(token), ENV), "ACCESS_DENIED");
  });

  it.each<[string, Record<string, string>]>([
    ["an empty audience", { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: "" }],
    ["a blank audience", { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: "  " }],
    ["no audience", { ACCESS_TEAM_DOMAIN: TEAM }],
    ["an empty team domain", { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: AUD }],
    ["no team domain", { ACCESS_AUD: AUD }],
  ])("fails closed with %s", async (_label, env) => {
    const token = await assertion();
    await expectHranaError(() => verifyAccessRequest(request(token), env), "AUTH_MISCONFIGURED");
  });

  describe("development bypass", () => {
    const DEV = { ENVIRONMENT: "development", ACCESS_DEV_BYPASS: "true" };

    it.each(["localhost", "127.0.0.1"])("applies to %s", async (host) => {
      await expect(verifyAccessRequest(request(undefined, host), DEV)).resolves.toBeUndefined();
    });

    it.each<[string, Record<string, string>, string]>([
      ["the environment is production", { ...DEV, ENVIRONMENT: "production" }, "localhost"],
      ["the flag is missing", { ENVIRONMENT: "development" }, "localhost"],
      ["the flag is not exactly true", { ...DEV, ACCESS_DEV_BYPASS: "1" }, "localhost"],
      ["the host is public", DEV, "db.example.com"],
      ["the host only resembles localhost", DEV, "localhost.example.com"],
    ])("does not apply if %s", async (_label, env, host) => {
      await expectHranaError(
        () => verifyAccessRequest(request(undefined, host), env),
        "AUTH_MISCONFIGURED",
      );
    });
  });
});
