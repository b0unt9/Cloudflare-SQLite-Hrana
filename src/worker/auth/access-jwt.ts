import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Env } from "../env";
import { HranaError } from "../errors";

type AccessEnv = Pick<
  Env,
  "ENVIRONMENT" | "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD" | "ACCESS_DEV_BYPASS"
>;

/** Key sets by team origin. Each one caches its keys and refetches them when a key ID is unknown. */
const jwksByOrigin = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getJwks(origin: string): ReturnType<typeof createRemoteJWKSet> {
  let jwks = jwksByOrigin.get(origin);
  if (jwks === undefined) {
    jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", origin));
    jwksByOrigin.set(origin, jwks);
  }
  return jwks;
}

function parseTeamOrigin(teamDomain: string): string | null {
  const host = teamDomain.trim().replace(/^https:\/\//, "");
  const url = URL.parse(`https://${host}`);
  return host === "" || url === null ? null : url.origin;
}

/**
 * Reports whether Access verification may be skipped for local development.
 *
 * All three conditions must hold, so that a single wrong setting cannot expose a deployment.
 */
function isDevBypassAllowed(request: Request, env: AccessEnv): boolean {
  const { hostname } = new URL(request.url);
  return (
    env.ENVIRONMENT === "development" &&
    env.ACCESS_DEV_BYPASS === "true" &&
    (hostname === "localhost" || hostname === "127.0.0.1")
  );
}

/**
 * Verifies that Cloudflare Access authenticated a management request.
 *
 * This repeats the check that Access performs at the edge, so the API stays closed if the Access
 * application is missing or does not cover the route.
 *
 * @param request - Incoming request.
 * @param env - Access settings. Verification fails if the team domain or audience is empty.
 * @throws {@link HranaError} `AUTH_MISCONFIGURED` if Access is not configured, or `ACCESS_DENIED`
 * if the `Cf-Access-Jwt-Assertion` header is missing or invalid.
 */
export async function verifyAccessRequest(request: Request, env: AccessEnv): Promise<void> {
  if (isDevBypassAllowed(request, env)) return;

  const audience = env.ACCESS_AUD?.trim() ?? "";
  const origin = parseTeamOrigin(env.ACCESS_TEAM_DOMAIN ?? "");
  // An empty audience must never reach the JWT library, where it could mean "accept any audience".
  if (audience === "" || origin === null) {
    throw new HranaError("AUTH_MISCONFIGURED", "Cloudflare Access is not configured");
  }

  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  if (assertion === null) {
    throw new HranaError("ACCESS_DENIED", "Cloudflare Access authentication is required");
  }
  try {
    await jwtVerify(assertion, getJwks(origin), {
      algorithms: ["RS256"],
      issuer: origin,
      audience,
      requiredClaims: ["exp"],
    });
  } catch {
    throw new HranaError("ACCESS_DENIED", "The Cloudflare Access token is invalid");
  }
}
