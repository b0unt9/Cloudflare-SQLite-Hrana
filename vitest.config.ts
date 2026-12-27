import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * Overrides the `wrangler.jsonc` limits, which all tests in a file would share because they run
 * from the same address. Tests of the limits use `createRateLimiter()` or a server of their own.
 */
const UNLIMITED = { simple: { limit: 1_000_000, period: 60 as const } };

export default defineConfig({
  test: {
    projects: [
      {
        // Runs inside workerd with real D1 and Durable Object SQLite bindings.
        plugins: [
          cloudflareTest(async () => ({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                JWT_SECRET: "test-secret-that-is-at-least-32-bytes-long",
                TEST_MIGRATIONS: await readD1Migrations("./migrations"),
              },
              ratelimits: {
                HTTP_IP_RATE_LIMITER: { namespace_id: "1001", ...UNLIMITED },
                HTTP_DB_RATE_LIMITER: { namespace_id: "1002", ...UNLIMITED },
                WS_IP_RATE_LIMITER: { namespace_id: "1003", ...UNLIMITED },
                WS_DB_RATE_LIMITER: { namespace_id: "1004", ...UNLIMITED },
              },
            },
          })),
        ],
        test: {
          name: "worker",
          include: ["test/worker/**/*.test.ts"],
          setupFiles: ["./test/support/reset-d1.ts"],
        },
      },
      {
        // Runs in Node.js against a local server that includes the static asset router.
        test: {
          name: "integration",
          environment: "node",
          include: ["test/{integration,e2e}/**/*.test.ts"],
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
