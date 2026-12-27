import { availableParallelism } from "node:os";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** Number of `workerd` processes that share the cases. Does not affect which cases are generated. */
const SHARDS = Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));

function readPositiveInteger(name: string, fallback: number): number {
  const text = process.env[name];
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, but it is "${text}"`);
  }
  return value;
}

const seed = readPositiveInteger("FUZZ_SEED", 20_261_227);
const runs = readPositiveInteger("FUZZ_RUNS", 60_000);

export default defineConfig({
  test: {
    projects: Array.from({ length: SHARDS }, (_, shard) => ({
      plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
      test: {
        name: `shard-${shard}`,
        include: ["test/fuzz/**/*.test.ts"],
        testTimeout: 300_000,
        provide: { fuzz: { seed, runs, shard, shards: SHARDS } },
      },
    })),
  },
});
