import { epochSeconds, type HranaJwtClaims, signHranaJwt } from "../auth/hrana-jwt";
import type { Env } from "../env";
import { HranaError } from "../errors";
import { callDatabase, warnOnFailure } from "./database-rpc";
import { databaseNotFound } from "./databases";
import { assertPage, type Page, type PageArgs, queryPage } from "./pagination";
import { invalidInput, parseName } from "./validation";

/** Token status. `ROTATING` tokens were replaced but remain usable during their grace period. */
export type ApiTokenStatus = "ACTIVE" | "ROTATING" | "REVOKED" | "EXPIRED";

/** Grace periods that a rotation supports: none, 5 minutes, 1 hour, 24 hours and 7 days. */
export const GRACE_PERIODS_SECONDS: readonly number[] = [0, 300, 3_600, 86_400, 604_800];

const MIN_LIFETIME_SECONDS = 60;
const MAX_LIFETIME_SECONDS = 10 * 365 * 86_400;

/** An API token as exposed by the GraphQL schema. */
export interface ApiToken {
  readonly jti: string;
  readonly name: string;
  readonly databaseUuid: string;
  readonly databaseName: string;
  readonly rw: boolean;
  readonly status: ApiTokenStatus;
  readonly expiresAt: number | null;
  readonly revokedAt: number | null;
  readonly replacedByJti: string | null;
  readonly replacesJti: string | null;
  readonly createdAt: number;
}

/** Conditions that listed tokens must all meet. Missing and `null` conditions match every token. */
export interface ApiTokenFilter {
  readonly search?: string | null;
  readonly databaseUuid?: string | null;
  readonly rw?: boolean | null;
  readonly status?: ApiTokenStatus | null;
}

/** Computes the status in SQL, so that it can also be used as a filter. `?1` is the current time. */
const STATUS_EXPRESSION = `
  CASE
    WHEN t.revoked_at IS NOT NULL THEN 'REVOKED'
    WHEN t.expires_at <= ?1 THEN 'EXPIRED'
    WHEN t.replaced_by_jti IS NOT NULL THEN 'ROTATING'
    ELSE 'ACTIVE'
  END`;

const TOKEN_COLUMNS = `
  t.jti, t.name, t.rw,
  t.database_uuid AS databaseUuid,
  d.name AS databaseName,
  ${STATUS_EXPRESSION} AS status,
  t.expires_at AS expiresAt,
  t.revoked_at AS revokedAt,
  t.replaced_by_jti AS replacedByJti,
  (SELECT old.jti FROM api_tokens AS old WHERE old.replaced_by_jti = t.jti) AS replacesJti,
  t.created_at AS createdAt`;

const FROM_TOKENS = "FROM api_tokens AS t JOIN databases AS d ON d.uuid = t.database_uuid";

type ApiTokenRow = Omit<ApiToken, "rw"> & { rw: number };

const toApiToken = (row: ApiTokenRow): ApiToken => ({ ...row, rw: row.rw === 1 });

async function requireApiToken(env: Env, jti: string): Promise<ApiToken> {
  const row = await env.METADATA_DB.prepare(
    `SELECT ${TOKEN_COLUMNS} ${FROM_TOKENS} WHERE t.jti = ?2`,
  )
    .bind(epochSeconds(), jti)
    .first<ApiTokenRow>();
  if (row === null) throw new HranaError("NOT_FOUND", "API key does not exist");
  return toApiToken(row);
}

/**
 * Lists tokens of all databases, starting with the newest.
 *
 * @param env - Worker bindings.
 * @param args - Page position and optional filter.
 * @returns The tokens of the page and the number of matches on all pages.
 * @throws {@link HranaError} `INVALID_INPUT` if the page position is out of range.
 */
export async function listApiTokens(
  env: Env,
  args: PageArgs & { filter?: ApiTokenFilter | null },
): Promise<Page<ApiToken>> {
  assertPage(args);
  const { search, databaseUuid, rw, status } = args.filter ?? {};
  const conditions = `
    (?2 = '' OR instr(lower(t.name), lower(?2)) > 0 OR instr(t.jti, lower(?2)) > 0)
    AND (?3 IS NULL OR t.database_uuid = ?3)
    AND (?4 IS NULL OR t.rw = ?4)
    AND (?5 IS NULL OR ${STATUS_EXPRESSION} = ?5)`;
  const values = [
    epochSeconds(),
    search?.trim() ?? "",
    databaseUuid ?? null,
    rw === null || rw === undefined ? null : Number(rw),
    status ?? null,
  ];
  const { rows, totals } = await queryPage<ApiTokenRow, { matching: number }>(
    env.METADATA_DB,
    env.METADATA_DB.prepare(
      `SELECT ${TOKEN_COLUMNS} ${FROM_TOKENS} WHERE ${conditions}
       ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?6 OFFSET ?7`,
    ).bind(...values, args.limit, args.offset),
    env.METADATA_DB.prepare(`SELECT count(*) AS matching ${FROM_TOKENS} WHERE ${conditions}`).bind(
      ...values,
    ),
  );
  return { items: rows.map(toApiToken), totalCount: totals.matching };
}

/** Signs the JWT of a token that is about to be stored. */
function signToken(
  env: Env,
  token: { jti: string; databaseUuid: string; rw: boolean; expiresAt: number | null },
  now: number,
): Promise<string> {
  const claims: HranaJwtClaims = {
    jti: token.jti,
    db_uuid: token.databaseUuid,
    rw: token.rw,
    iat: now,
    ...(token.expiresAt === null ? {} : { exp: token.expiresAt }),
  };
  return signHranaJwt(claims, env.JWT_SECRET);
}

/**
 * Describes a token that was just stored.
 *
 * Reading it back from D1 could fail, and then its JWT would be lost with the response.
 */
function toNewApiToken(
  token: Omit<ApiToken, "status" | "revokedAt" | "replacedByJti" | "replacesJti">,
  replacesJti: string | null = null,
): ApiToken {
  return { ...token, status: "ACTIVE", revokedAt: null, replacedByJti: null, replacesJti };
}

/**
 * Creates a token.
 *
 * @param env - Worker bindings.
 * @param input - Database, name, permission and lifetime. The lifetime is 60 seconds to 10 years,
 * or `null` for a token that never expires.
 * @returns The metadata and the JWT, which is not stored anywhere.
 * @throws {@link HranaError} `INVALID_INPUT` or `NOT_FOUND`.
 */
export async function createApiToken(
  env: Env,
  input: { databaseUuid: string; name: string; rw: boolean; expiresInSeconds?: number | null },
) {
  const name = parseName(input.name);
  const { databaseUuid, rw } = input;
  const lifetime = input.expiresInSeconds ?? null;
  if (lifetime !== null && (lifetime < MIN_LIFETIME_SECONDS || lifetime > MAX_LIFETIME_SECONDS)) {
    throw invalidInput(
      `expiresInSeconds must be ${MIN_LIFETIME_SECONDS} to ${MAX_LIFETIME_SECONDS}`,
    );
  }
  const now = epochSeconds();
  const jti = crypto.randomUUID();
  const expiresAt = lifetime === null ? null : now + lifetime;
  // Sign first, so that an invalid JWT_SECRET leaves no unusable token behind.
  const jwt = await signToken(env, { jti, databaseUuid, rw, expiresAt }, now);
  const row = await env.METADATA_DB.prepare(
    `INSERT INTO api_tokens (jti, database_uuid, name, rw, expires_at, created_at)
     SELECT ?1, uuid, ?3, ?4, ?5, ?6 FROM databases WHERE uuid = ?2
     RETURNING (SELECT name FROM databases WHERE uuid = ?2) AS databaseName`,
  )
    .bind(jti, databaseUuid, name, Number(rw), expiresAt, now)
    .first<{ databaseName: string }>();
  if (row === null) throw databaseNotFound();
  const { databaseName } = row;
  const token = { jti, name, databaseUuid, databaseName, rw, expiresAt, createdAt: now };
  return { apiToken: toNewApiToken(token), jwt, warning: null };
}

/**
 * Replaces a token with a new one.
 *
 * Without a grace period, the old token is revoked at once and its connections are closed.
 * Otherwise it expires at the end of the grace period, or earlier if it would have expired anyway.
 *
 * @param env - Worker bindings.
 * @param jti - ID of the token to replace.
 * @param gracePeriodSeconds - One of {@link GRACE_PERIODS_SECONDS}.
 * @returns The new token and its JWT, which is not stored anywhere. `warning` is set if open
 * connections could not be notified.
 * @throws {@link HranaError} `INVALID_INPUT`, `NOT_FOUND`, or `CONFLICT` if the token is not active.
 */
export async function rotateApiToken(env: Env, jti: string, gracePeriodSeconds: number) {
  if (!GRACE_PERIODS_SECONDS.includes(gracePeriodSeconds)) {
    throw invalidInput(`gracePeriodSeconds must be one of ${GRACE_PERIODS_SECONDS.join(", ")}`);
  }
  const old = await requireApiToken(env, jti);
  const now = epochSeconds();
  const isImmediate = gracePeriodSeconds === 0;
  const graceEndsAt = Math.min(now + gracePeriodSeconds, old.expiresAt ?? Infinity);
  const replacement = {
    jti: crypto.randomUUID(),
    name: old.name,
    databaseUuid: old.databaseUuid,
    databaseName: old.databaseName,
    rw: old.rw,
    expiresAt: old.expiresAt === null ? null : now + (old.expiresAt - old.createdAt),
    createdAt: now,
  };
  const jwt = await signToken(env, replacement, now);

  // Both statements check the state again, because another rotation may have happened since. The
  // batch is a transaction, so either both of them have an effect or neither does.
  const isActive =
    "revoked_at IS NULL AND replaced_by_jti IS NULL AND (expires_at IS NULL OR expires_at > ?2)";
  const [inserted] = await env.METADATA_DB.batch([
    env.METADATA_DB.prepare(
      `INSERT INTO api_tokens (jti, database_uuid, name, rw, expires_at, created_at)
       SELECT ?3, database_uuid, name, rw, ?4, ?2 FROM api_tokens WHERE jti = ?1 AND ${isActive}`,
    ).bind(jti, now, replacement.jti, replacement.expiresAt),
    env.METADATA_DB.prepare(
      `UPDATE api_tokens SET replaced_by_jti = ?3, ${isImmediate ? "revoked_at" : "expires_at"} = ?4
       WHERE jti = ?1 AND ${isActive}`,
    ).bind(jti, now, replacement.jti, isImmediate ? now : graceEndsAt),
  ]);
  if (inserted?.meta.changes !== 1) {
    throw new HranaError("CONFLICT", "Only an active API key can be rotated");
  }

  // From here on the new JWT must be returned in any case, because it cannot be retrieved later.
  const warning = await warnOnFailure(
    () =>
      callDatabase(env, old.databaseUuid, async (stub) => {
        if (isImmediate) await stub.revokeToken(jti);
        else await stub.updateTokenExpiry(jti, graceEndsAt);
      }),
    "The new API key is ready, but open connections using the old one could not be notified and may remain usable. Revoke the old key to close them.",
  );
  return { apiToken: toNewApiToken(replacement, jti), jwt, warning };
}

/**
 * Revokes a token. Revoking it again repeats the notification of its connections.
 *
 * @param env - Worker bindings.
 * @param jti - ID of the token.
 * @returns The revoked token. `warning` is set if its open connections could not be closed.
 * @throws {@link HranaError} `NOT_FOUND` if the token does not exist.
 */
export async function revokeApiToken(env: Env, jti: string) {
  const { databaseUuid } = await requireApiToken(env, jti);
  await env.METADATA_DB.prepare(
    "UPDATE api_tokens SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL",
  )
    .bind(epochSeconds(), jti)
    .run();
  const warning = await warnOnFailure(
    () => callDatabase(env, databaseUuid, (stub) => stub.revokeToken(jti)),
    "The API key was revoked, but its open connections could not be closed. Revoke it again to retry.",
  );
  return { apiToken: await requireApiToken(env, jti), warning };
}
