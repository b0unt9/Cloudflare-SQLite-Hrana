import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const db = () => env.METADATA_DB;

async function insertDatabase(uuid: string, name: string) {
  await db()
    .prepare("INSERT INTO databases (uuid, name, created_at, updated_at) VALUES (?, ?, 1, 1)")
    .bind(uuid, name)
    .run();
}

async function insertToken(jti: string, databaseUuid: string, replacedBy: string | null = null) {
  await db()
    .prepare(
      "INSERT INTO api_tokens (jti, database_uuid, name, rw, replaced_by_jti, created_at) VALUES (?, ?, 'key', 1, ?, 1)",
    )
    .bind(jti, databaseUuid, replacedBy)
    .run();
}

describe("D1 metadata schema", () => {
  it("rejects a duplicate database name", async () => {
    await insertDatabase("db-1", "운영 🌍");
    await expect(insertDatabase("db-2", "운영 🌍")).rejects.toThrow(/UNIQUE/);
  });

  it("rejects a token for an unknown database", async () => {
    await expect(insertToken("a", "missing")).rejects.toThrow(/FOREIGN KEY/);
  });

  it("deletes the tokens of a deleted database, including rotated ones", async () => {
    await insertDatabase("db-1", "one");
    await insertToken("new", "db-1");
    await insertToken("old", "db-1", "new");
    await db().prepare("DELETE FROM databases WHERE uuid = 'db-1'").run();
    expect(await db().prepare("SELECT count(*) AS n FROM api_tokens").first("n")).toBe(0);
  });

  it("clears the rotation link when the replacement token is deleted", async () => {
    await insertDatabase("db-1", "one");
    await insertToken("new", "db-1");
    await insertToken("old", "db-1", "new");
    await db().prepare("DELETE FROM api_tokens WHERE jti = 'new'").run();
    const row = await db().prepare("SELECT jti, replaced_by_jti FROM api_tokens").first();
    expect(row).toEqual({ jti: "old", replaced_by_jti: null });
  });
});
