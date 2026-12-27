import type { Env } from "../env";
import { HranaError } from "../errors";
import { epochSeconds, type HranaJwtClaims, verifyHranaJwt } from "./hrana-jwt";

/** The access that a verified Hrana API token grants. */
export interface HranaAuth {
  readonly jti: string;
  readonly databaseUuid: string;
  /** Whether both the JWT and D1 allow writes. */
  readonly rw: boolean;
  /** The earlier of the JWT and D1 expiry times in epoch seconds, or `null` if neither is set. */
  readonly expiresAt: number | null;
}

function earliest(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/**
 * Authenticates a Hrana API token against its signature and then against D1.
 *
 * Forged, expired and misdirected tokens are rejected before D1 is queried, so they cannot be used
 * to generate billed D1 reads.
 *
 * @param env - Bindings that hold the signing secret and the metadata database.
 * @param token - Compact JWT presented by the client.
 * @param expectedDatabaseUuid - Database that the token must belong to, if it is already known.
 * @param now - Current time in epoch seconds.
 * @returns The access granted by the token.
 * @throws {@link HranaError} with an `AUTH_*` code if the token does not grant access.
 */
export async function authenticateHranaToken(
  env: Pick<Env, "JWT_SECRET" | "METADATA_DB">,
  token: string,
  expectedDatabaseUuid?: string,
  now: number = epochSeconds(),
): Promise<HranaAuth> {
  const claims = await verifyHranaJwt(token, env.JWT_SECRET, now);
  if (expectedDatabaseUuid !== undefined && claims.db_uuid !== expectedDatabaseUuid) {
    throw new HranaError("AUTH_JWT_INVALID", "API key is for another database");
  }
  return authorizeHranaClaims(env, claims, now);
}

/**
 * Checks in D1 whether a token with a valid signature may still be used.
 *
 * @param env - Metadata database binding.
 * @param claims - Claims returned by {@link verifyHranaJwt}.
 * @param now - Current time in epoch seconds.
 * @returns The access granted by the token.
 * @throws {@link HranaError} `AUTH_TOKEN_INACTIVE` if the token was revoked or has expired, or if its
 * database does not exist.
 */
export async function authorizeHranaClaims(
  env: Pick<Env, "METADATA_DB">,
  claims: HranaJwtClaims,
  now: number = epochSeconds(),
): Promise<HranaAuth> {
  const row = await env.METADATA_DB.prepare(
    `SELECT t.rw, t.expires_at
     FROM api_tokens AS t
     JOIN databases AS d ON d.uuid = t.database_uuid
     WHERE t.jti = ?1
       AND t.database_uuid = ?2
       AND t.revoked_at IS NULL
       AND (t.expires_at IS NULL OR t.expires_at > ?3)`,
  )
    .bind(claims.jti, claims.db_uuid, now)
    .first<{ rw: number; expires_at: number | null }>();
  if (row === null) {
    throw new HranaError("AUTH_TOKEN_INACTIVE", "API key is no longer active");
  }

  return {
    jti: claims.jti,
    databaseUuid: claims.db_uuid,
    rw: claims.rw && row.rw === 1,
    expiresAt: earliest(claims.exp ?? null, row.expires_at),
  };
}
