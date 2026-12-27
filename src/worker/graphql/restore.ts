import { epochSeconds } from "../auth/hrana-jwt";
import type { Env } from "../env";
import { HranaError } from "../errors";
import { callDatabase, warnOnFailure } from "./database-rpc";
import { type Database, requireDatabase } from "./databases";
import { invalidInput } from "./validation";

/** Period for which Cloudflare keeps the history of a Durable Object. */
const RETENTION_SECONDS = 30 * 86_400;

/** Restarts a Durable Object, which always rejects the call that requests it. */
function restart(env: Env, uuid: string): Promise<void> {
  return callDatabase(env, uuid, async (stub) => {
    try {
      await stub.restart();
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("restarting")) throw error;
    }
  });
}

/** Restores a database in two steps, so that the undo bookmark can be stored in between. */
async function restore(env: Env, database: Database, target: string | number) {
  const { uuid } = database;
  let undoBookmark: string;
  try {
    undoBookmark = await callDatabase(env, uuid, (stub) => stub.prepareRestore(target));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new HranaError("PITR_FAILED", `The database could not be restored: ${reason}`);
  }

  // The restoration is scheduled now and happens whenever the Durable Object restarts next. The
  // restart must therefore not depend on whether the bookmark could be stored.
  const updatedAt = epochSeconds();
  const storageWarning = await warnOnFailure(
    () =>
      env.METADATA_DB.prepare(
        "UPDATE databases SET last_undo_bookmark = ?, updated_at = ? WHERE uuid = ?",
      )
        .bind(undoBookmark, updatedAt, uuid)
        .run(),
    "The undo bookmark could not be stored. Copy it now if you may want to undo the restore.",
  );
  const restartWarning = await warnOnFailure(
    () => restart(env, uuid),
    "The database could not be restarted. The restore takes effect at its next restart.",
  );
  const warnings = [storageWarning, restartWarning].filter((warning) => warning !== null);
  return {
    // Reading the database again could fail, and then the bookmark would be lost with the response.
    database:
      storageWarning === null
        ? { ...database, lastUndoBookmark: undoBookmark, updatedAt }
        : database,
    undoBookmark,
    warning: warnings.length === 0 ? null : warnings.join(" "),
  };
}

/**
 * Restores a database to an earlier state.
 *
 * @param env - Worker bindings.
 * @param input - Database, and either a bookmark or a time in epoch seconds. The time must be
 * within the last 30 days and not before the creation of the database.
 * @returns The database and a bookmark that undoes the restoration. `warning` is set if the
 * bookmark could not be stored or the database could not be restarted.
 * @throws {@link HranaError} `INVALID_INPUT`, `NOT_FOUND` or `PITR_FAILED`.
 */
export async function restoreDatabase(
  env: Env,
  input: { databaseUuid: string; timestamp?: number | null; bookmark?: string | null },
) {
  const timestamp = input.timestamp ?? null;
  const bookmark = input.bookmark?.trim() || null;
  const target = timestamp ?? bookmark;
  if (target === null || (timestamp !== null && bookmark !== null)) {
    throw invalidInput("Exactly one of timestamp and bookmark must be specified");
  }
  const now = epochSeconds();
  if (timestamp !== null && (timestamp > now || timestamp < now - RETENTION_SECONDS)) {
    throw invalidInput("timestamp must be within the last 30 days");
  }
  const database = await requireDatabase(env, input.databaseUuid);
  if (timestamp !== null && timestamp < database.createdAt) {
    throw invalidInput("timestamp must not be earlier than the creation of the database");
  }
  return restore(env, database, target);
}

/**
 * Undoes the most recent restoration.
 *
 * @param env - Worker bindings.
 * @param uuid - Database UUID.
 * @returns The same as {@link restoreDatabase}. The new bookmark undoes the undo.
 * @throws {@link HranaError} `NOT_FOUND`, `CONFLICT` if there is nothing to undo, or `PITR_FAILED`.
 */
export async function undoRestore(env: Env, uuid: string) {
  const database = await requireDatabase(env, uuid);
  if (database.lastUndoBookmark === null) {
    throw new HranaError("CONFLICT", "The database has not been restored before");
  }
  return restore(env, database, database.lastUndoBookmark);
}
