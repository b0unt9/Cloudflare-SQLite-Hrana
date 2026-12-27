import { epochSeconds } from "../auth/hrana-jwt";
import type { Env } from "../env";
import { HranaError } from "../errors";
import { callDatabase, warnOnFailure } from "./database-rpc";
import { assertPage, type Page, type PageArgs, queryPage } from "./pagination";
import { parseName } from "./validation";

/** Largest fleet for which a list always shows current sizes. */
const MAX_FLEET_FOR_LIVE_SIZES = 20;
/** Number of Durable Objects that are queried at the same time. */
const SIZE_QUERY_CONCURRENCY = 5;

/** A database as exposed by the GraphQL schema. */
export interface Database {
  readonly uuid: string;
  readonly name: string;
  /** Name of the GraphQL enum value. */
  readonly locationHint: string | null;
  readonly sizeBytes: number;
  readonly usableApiTokenCount: number;
  readonly lastUndoBookmark: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface DatabaseRow {
  uuid: string;
  name: string;
  location_hint: string | null;
  size_bytes: number;
  last_undo_bookmark: string | null;
  created_at: number;
  updated_at: number;
  usable_token_count: number;
}

const SELECT_DATABASES = `
  SELECT d.*, (
    SELECT count(*) FROM api_tokens AS t
    WHERE t.database_uuid = d.uuid
      AND t.revoked_at IS NULL
      AND (t.expires_at IS NULL OR t.expires_at > ?1)
  ) AS usable_token_count
  FROM databases AS d`;

/** Converts between enum values such as `APAC_NE` and location hints such as `apac-ne`. */
const toLocationHint = (value: string) =>
  value.toLowerCase().replace("_", "-") as DurableObjectLocationHint;
const fromLocationHint = (hint: string) => hint.toUpperCase().replace("-", "_");

function toDatabase(row: DatabaseRow): Database {
  return {
    uuid: row.uuid,
    name: row.name,
    locationHint: row.location_hint === null ? null : fromLocationHint(row.location_hint),
    sizeBytes: row.size_bytes,
    usableApiTokenCount: row.usable_token_count,
    lastUndoBookmark: row.last_undo_bookmark,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Creates the error for a database that does not exist.
 *
 * @returns A `NOT_FOUND` error for the caller to throw.
 */
export function databaseNotFound(): HranaError {
  return new HranaError("NOT_FOUND", "Database does not exist");
}

/**
 * Reads the metadata of a database without waking its Durable Object.
 *
 * @param env - Worker bindings.
 * @param uuid - Database UUID.
 * @returns The metadata with the cached size.
 * @throws {@link HranaError} `NOT_FOUND` if it does not exist.
 */
export async function requireDatabase(env: Env, uuid: string): Promise<Database> {
  const row = await env.METADATA_DB.prepare(`${SELECT_DATABASES} WHERE d.uuid = ?2`)
    .bind(epochSeconds(), uuid)
    .first<DatabaseRow>();
  if (row === null) throw databaseNotFound();
  return toDatabase(row);
}

/** Reads current sizes, updates the cache in D1, and keeps the cached size of failing databases. */
async function syncSizes(env: Env, databases: readonly Database[]): Promise<Database[]> {
  const synced = [...databases];
  const pending = databases.entries();
  const worker = async () => {
    for (const [i, database] of pending) {
      await warnOnFailure(async () => {
        const sizeBytes = await callDatabase(env, database.uuid, (stub) => stub.getDatabaseSize());
        synced[i] = { ...database, sizeBytes };
      }, `Failed to read the size of database ${database.uuid}`);
    }
  };
  await Promise.all(Array.from({ length: SIZE_QUERY_CONCURRENCY }, worker));

  const updates = synced
    .filter((database, i) => database.sizeBytes !== databases[i]?.sizeBytes)
    .map(({ sizeBytes, uuid }) =>
      env.METADATA_DB.prepare("UPDATE databases SET size_bytes = ? WHERE uuid = ?").bind(
        sizeBytes,
        uuid,
      ),
    );
  if (updates.length > 0) await env.METADATA_DB.batch(updates);
  return synced;
}

/**
 * Makes the size of databases a resolver that reads the current sizes.
 *
 * GraphQL calls it only if the query selects the size, so other queries wake no Durable Objects. All
 * databases share one call of {@link syncSizes}.
 */
function withLiveSizes(env: Env, databases: readonly Database[]) {
  let synced: Promise<Database[]> | undefined;
  return databases.map((database, i) => ({
    ...database,
    sizeBytes: async () => {
      synced ??= syncSizes(env, databases);
      return (await synced)[i]?.sizeBytes ?? database.sizeBytes;
    },
  }));
}

/**
 * Returns totals across all databases from D1 only.
 *
 * @param env - Worker bindings.
 * @returns The number of databases, the sum of their cached sizes in bytes, and the number of
 * usable tokens.
 */
export async function getSummary(env: Env) {
  return env.METADATA_DB.prepare(
    `SELECT
       (SELECT count(*) FROM databases) AS databaseCount,
       (SELECT coalesce(sum(size_bytes), 0) FROM databases) AS totalSizeBytes,
       (SELECT count(*) FROM api_tokens
        WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)) AS usableApiTokenCount`,
  )
    .bind(epochSeconds())
    .first();
}

/**
 * Lists databases by name.
 *
 * Reading a current size wakes the Durable Object. For large fleets the list therefore shows cached
 * sizes, unless the caller explicitly asks for current ones.
 *
 * @param env - Worker bindings.
 * @param args - Page position, optional search text for names and UUIDs, and whether to read
 * current sizes.
 * @returns The databases of the page and the number of matches on all pages. Current sizes are
 * resolvers that run only if the query selects them.
 * @throws {@link HranaError} `INVALID_INPUT` if the page position is out of range.
 */
export async function listDatabases(
  env: Env,
  args: PageArgs & { search?: string | null; refreshSizes: boolean },
): Promise<Page<Database | ReturnType<typeof withLiveSizes>[number]>> {
  assertPage(args);
  const search = args.search?.trim() ?? "";
  const matches = "instr(lower(d.name), lower(?2)) > 0 OR d.uuid = lower(?2)";
  const { rows, totals } = await queryPage<DatabaseRow, { total: number; matching: number }>(
    env.METADATA_DB,
    env.METADATA_DB.prepare(
      `${SELECT_DATABASES} WHERE ${matches} ORDER BY d.name LIMIT ?3 OFFSET ?4`,
    ).bind(epochSeconds(), search, args.limit, args.offset),
    env.METADATA_DB.prepare(
      `SELECT count(*) AS total, coalesce(sum(${matches.replaceAll("?2", "?1")}), 0) AS matching
       FROM databases AS d`,
    ).bind(search),
  );
  const databases = rows.map(toDatabase);
  const isLive = args.refreshSizes || totals.total <= MAX_FLEET_FOR_LIVE_SIZES;
  return {
    items: isLive ? withLiveSizes(env, databases) : databases,
    totalCount: totals.matching,
  };
}

/**
 * Returns a database with its current size, or `null` if it does not exist.
 *
 * @param env - Worker bindings.
 * @param uuid - Database UUID.
 * @returns The database, whose size is a resolver that wakes its Durable Object, or `null`.
 */
export async function getDatabase(env: Env, uuid: string) {
  try {
    const [database] = withLiveSizes(env, [await requireDatabase(env, uuid)]);
    return database;
  } catch (error) {
    if (error instanceof HranaError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

/**
 * Creates a database.
 *
 * @param env - Worker bindings.
 * @param input - Unique name of 1 to 64 characters, and the preferred region as a GraphQL enum
 * value.
 * @returns The new database.
 * @throws {@link HranaError} `INVALID_INPUT` or `CONFLICT` if the name is invalid or in use.
 */
export async function createDatabase(
  env: Env,
  input: { name: string; locationHint?: string | null },
): Promise<Database> {
  const name = parseName(input.name);
  const hint = input.locationHint ? toLocationHint(input.locationHint) : null;
  const uuid = crypto.randomUUID();
  const now = epochSeconds();
  const { meta } = await env.METADATA_DB.prepare(
    `INSERT INTO databases (uuid, name, location_hint, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?4) ON CONFLICT (name) DO NOTHING`,
  )
    .bind(uuid, name, hint, now)
    .run();
  if (meta.changes === 0) {
    throw new HranaError("CONFLICT", `A database named "${name}" already exists`);
  }

  // The first call determines the region of the Durable Object. The database is usable in any case.
  await warnOnFailure(async () => {
    const size = await callDatabase(env, uuid, (stub) => stub.getDatabaseSize(), hint ?? undefined);
    await env.METADATA_DB.prepare("UPDATE databases SET size_bytes = ? WHERE uuid = ?")
      .bind(size, uuid)
      .run();
  }, `Failed to initialize database ${uuid}`);
  return requireDatabase(env, uuid);
}

/**
 * Deletes all contents of a database but keeps the database and its tokens.
 *
 * @param env - Worker bindings.
 * @param uuid - Database UUID.
 * @returns The database with the size of its empty storage.
 * @throws {@link HranaError} `NOT_FOUND` if it does not exist.
 */
export async function resetDatabase(env: Env, uuid: string): Promise<Database> {
  await requireDatabase(env, uuid);
  const size = await callDatabase(env, uuid, (stub) => stub.resetDatabase());
  await env.METADATA_DB.prepare(
    "UPDATE databases SET size_bytes = ?, updated_at = ? WHERE uuid = ?",
  )
    .bind(size, epochSeconds(), uuid)
    .run();
  return requireDatabase(env, uuid);
}

/**
 * Deletes a database with its contents and tokens.
 *
 * @param env - Worker bindings.
 * @param uuid - Database UUID.
 * @returns The UUID. `warning` is set if the storage of the Durable Object could not be deleted.
 * @throws {@link HranaError} `NOT_FOUND` if it does not exist.
 */
export async function deleteDatabase(env: Env, uuid: string) {
  // Delete the metadata first, so that no client can connect while the storage is deleted.
  const { meta } = await env.METADATA_DB.prepare("DELETE FROM databases WHERE uuid = ?")
    .bind(uuid)
    .run();
  if (meta.changes === 0) throw databaseNotFound();
  const warning = await warnOnFailure(
    () => callDatabase(env, uuid, (stub) => stub.destroyDatabase()),
    `The database was removed, but the storage of its Durable Object "${uuid}" could not be deleted`,
  );
  return { uuid, warning };
}
