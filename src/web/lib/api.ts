import { request } from "@/lib/graphql";

/** Regions for a new database, as defined by the `LocationHint` enum of the API. */
export const LOCATIONS = {
  WNAM: "Western North America",
  ENAM: "Eastern North America",
  SAM: "South America",
  WEUR: "Western Europe",
  EEUR: "Eastern Europe",
  APAC: "Asia-Pacific",
  APAC_NE: "Northeast Asia-Pacific",
  APAC_SE: "Southeast Asia-Pacific",
  OC: "Oceania",
  AFR: "Africa",
  ME: "Middle East",
} as const;

/** Region in which a new database should be placed. */
export type LocationHint = keyof typeof LOCATIONS;

/** A database as returned by the management API. Sizes are in bytes and may be cached in lists. */
export interface Database {
  readonly uuid: string;
  readonly name: string;
  readonly locationHint: LocationHint | null;
  readonly sizeBytes: number;
  readonly usableApiTokenCount: number;
  readonly lastUndoBookmark: string | null;
  /** In seconds since the Unix epoch, like all other times. */
  readonly createdAt: number;
}

/** Token status labels. */
export const TOKEN_STATUSES = {
  ACTIVE: "Active",
  ROTATING: "Rotating (Grace Period)",
  REVOKED: "Revoked",
  EXPIRED: "Expired",
} as const;

/** Token status. `ACTIVE` and `ROTATING` tokens can be used. */
export type ApiTokenStatus = keyof typeof TOKEN_STATUSES;

/**
 * Metadata of an API token. `replacedByJti` and `replacesJti` link the two tokens of a rotation.
 */
export interface ApiToken {
  readonly jti: string;
  readonly name: string;
  readonly databaseUuid: string;
  readonly databaseName: string;
  readonly rw: boolean;
  readonly status: ApiTokenStatus;
  readonly expiresAt: number | null;
  readonly replacedByJti: string | null;
  readonly replacesJti: string | null;
  readonly createdAt: number;
}

/** Items of one page and the number of items on all pages. */
export interface Page<T> {
  readonly items: readonly T[];
  readonly totalCount: number;
}

/** A new token. The JWT cannot be retrieved again. */
export interface ApiTokenSecret {
  readonly apiToken: ApiToken;
  readonly jwt: string;
  readonly warning: string | null;
}

/**
 * Result of a restore, with a bookmark that undoes it. The warning may ask the user to save the
 * bookmark.
 */
export interface RestoreResult {
  readonly undoBookmark: string;
  readonly warning: string | null;
}

const DATABASE_FIELDS =
  "uuid name locationHint sizeBytes usableApiTokenCount lastUndoBookmark createdAt";
const TOKEN_FIELDS =
  "jti name databaseUuid databaseName rw status expiresAt replacedByJti replacesJti createdAt";

/** Data of {@link OVERVIEW_QUERY}. */
export interface OverviewData {
  readonly summary: {
    readonly databaseCount: number;
    readonly totalSizeBytes: number;
    readonly usableApiTokenCount: number;
  };
  readonly databases: Page<Database>;
}

/** Summary and one page of databases. */
export const OVERVIEW_QUERY = `
  query Overview($search: String, $limit: Int, $offset: Int, $refreshSizes: Boolean) {
    summary { databaseCount totalSizeBytes usableApiTokenCount }
    databases(search: $search, limit: $limit, offset: $offset, refreshSizes: $refreshSizes) {
      totalCount
      items { ${DATABASE_FIELDS} }
    }
  }`;

/** Names of databases, without their sizes so that no database has to wake up. */
export const DATABASE_NAMES_QUERY = `
  query DatabaseNames($search: String) {
    databases(search: $search, limit: 100) { totalCount items { uuid name } }
  }`;

/** A single database with its current size. */
export const DATABASE_QUERY = `
  query Database($uuid: ID!) { database(uuid: $uuid) { ${DATABASE_FIELDS} } }`;

/** One page of tokens. */
export const TOKENS_QUERY = `
  query ApiTokens($filter: ApiTokenFilter, $limit: Int, $offset: Int) {
    apiTokens(filter: $filter, limit: $limit, offset: $offset) {
      totalCount
      items { ${TOKEN_FIELDS} }
    }
  }`;

/**
 * Creates a database and returns its UUID.
 *
 * @param name - Unique name of 1 to 64 characters.
 * @param locationHint - Preferred region, or `null` to let Cloudflare choose.
 * @returns The UUID of the new database.
 * @throws {@link ApiError} if the request or the operation fails.
 */
export async function createDatabase(name: string, locationHint: LocationHint | null) {
  const { createDatabase: created } = await request<{ createDatabase: { uuid: string } }>(
    "mutation ($input: CreateDatabaseInput!) { createDatabase(input: $input) { uuid } }",
    { input: { name, locationHint } },
  );
  return created.uuid;
}

/**
 * Deletes all contents of a database.
 *
 * @param uuid - Database UUID. Its API tokens remain valid.
 * @throws {@link ApiError} if the request or the operation fails.
 */
export async function resetDatabase(uuid: string): Promise<void> {
  await request("mutation ($uuid: ID!) { resetDatabase(uuid: $uuid) { uuid } }", { uuid });
}

/**
 * Deletes a database and returns a warning if its storage could not be deleted.
 *
 * @param uuid - Database UUID.
 * @returns The warning, or `null` if everything was deleted.
 * @throws {@link ApiError} if the request or the operation fails.
 */
export async function deleteDatabase(uuid: string): Promise<string | null> {
  const { deleteDatabase: deleted } = await request<{ deleteDatabase: { warning: string | null } }>(
    "mutation ($uuid: ID!) { deleteDatabase(uuid: $uuid) { warning } }",
    { uuid },
  );
  return deleted.warning;
}

/**
 * Creates a token.
 *
 * @param input - Database, name, permission and lifetime. A lifetime of `null` means that the token
 * never expires.
 * @returns The token with its JWT, which is available only once.
 * @throws {@link ApiError} if the request or the operation fails.
 */
export async function createApiToken(input: {
  databaseUuid: string;
  name: string;
  rw: boolean;
  expiresInSeconds: number | null;
}): Promise<ApiTokenSecret> {
  const { createApiToken: created } = await request<{ createApiToken: ApiTokenSecret }>(
    `mutation ($input: CreateApiTokenInput!) {
      createApiToken(input: $input) { jwt warning apiToken { ${TOKEN_FIELDS} } }
    }`,
    { input },
  );
  return created;
}

/**
 * Replaces a token. The old one remains usable during the grace period.
 *
 * @param jti - ID of an active token.
 * @param gracePeriodSeconds - 0, 300, 3600, 86400 or 604800. With 0, the old token is revoked
 * immediately.
 * @returns The new token with its JWT, and a warning if open connections could not be notified.
 * @throws {@link ApiError} if the request or the operation fails.
 */
export async function rotateApiToken(
  jti: string,
  gracePeriodSeconds: number,
): Promise<ApiTokenSecret> {
  const { rotateApiToken: rotated } = await request<{ rotateApiToken: ApiTokenSecret }>(
    `mutation ($jti: ID!, $gracePeriodSeconds: Int!) {
      rotateApiToken(jti: $jti, gracePeriodSeconds: $gracePeriodSeconds) {
        jwt warning apiToken { ${TOKEN_FIELDS} }
      }
    }`,
    { jti, gracePeriodSeconds },
  );
  return rotated;
}

/**
 * Revokes a token and returns a warning if its connections could not be closed.
 *
 * @param jti - ID of the token. A revoked token can be revoked again to retry closing its
 * connections.
 * @returns The warning, or `null` if all connections were closed.
 * @throws {@link ApiError} if the request or the operation fails.
 */
export async function revokeApiToken(jti: string): Promise<string | null> {
  const { revokeApiToken: revoked } = await request<{ revokeApiToken: { warning: string | null } }>(
    "mutation ($jti: ID!) { revokeApiToken(jti: $jti) { warning } }",
    { jti },
  );
  return revoked.warning;
}

/**
 * Restores a database to a time or bookmark.
 *
 * @param databaseUuid - Database UUID.
 * @param target - Bookmark, or a time within the last 30 days in epoch seconds.
 * @returns A bookmark that undoes the restore, and a warning if a later step failed.
 * @throws {@link ApiError} if the request or the operation fails.
 */
export async function restoreDatabase(
  databaseUuid: string,
  target: { timestamp: number } | { bookmark: string },
): Promise<RestoreResult> {
  const { restoreDatabasePitr } = await request<{ restoreDatabasePitr: RestoreResult }>(
    `mutation ($input: RestoreDatabaseInput!) {
      restoreDatabasePitr(input: $input) { undoBookmark warning }
    }`,
    { input: { databaseUuid, ...target } },
  );
  return restoreDatabasePitr;
}

/**
 * Undoes the most recent database restore.
 *
 * @param databaseUuid - Database UUID.
 * @returns A bookmark that undoes the undo, and a warning if a later step failed.
 * @throws {@link ApiError} if the request or the operation fails.
 */
export async function undoRestore(databaseUuid: string): Promise<RestoreResult> {
  const { undoDatabasePitr } = await request<{ undoDatabasePitr: RestoreResult }>(
    `mutation ($databaseUuid: ID!) {
      undoDatabasePitr(databaseUuid: $databaseUuid) { undoBookmark warning }
    }`,
    { databaseUuid },
  );
  return undoDatabasePitr;
}
