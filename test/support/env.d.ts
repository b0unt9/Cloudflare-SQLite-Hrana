import type { D1Migration } from "cloudflare:test";
import type { Env as WorkerEnv } from "../../src/worker/env";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      readonly JWT_SECRET: string;
      readonly TEST_MIGRATIONS: D1Migration[];
    }
  }
}
