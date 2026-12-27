import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

// Tests in one file share a D1 database, so clear it to avoid collisions on names and token IDs.
beforeEach(async () => {
  await applyD1Migrations(env.METADATA_DB, env.TEST_MIGRATIONS);
  await env.METADATA_DB.batch([
    env.METADATA_DB.prepare("DELETE FROM api_tokens"),
    env.METADATA_DB.prepare("DELETE FROM databases"),
  ]);
});
