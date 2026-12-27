import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, inject, it } from "vitest";
import { type FuzzFailure, type FuzzProgress, type FuzzStats, runBatch } from "./runner";

declare module "vitest" {
  interface ProvidedContext {
    fuzz: { seed: number; runs: number; shard: number; shards: number };
  }
}

/** Cases per Durable Object. */
const BATCH_SIZE = 1_000;
/** Lower bounds on useful cases, as a share of all cases: 5% of 50,000 is 2,500. */
const MIN_MUTATING_SHARE = 0.05;
const MIN_ALLOWED_SHARE = 0.05;
/** Below this number of cases, for example when replaying a failure, shares are not meaningful. */
const MIN_CASES_FOR_SHARES = 2_000;

it("keeps the SQL processor consistent with Durable Object SQLite", async () => {
  const { seed, runs, shard, shards } = inject("fuzz");
  const stats: FuzzStats = {
    cases: 0,
    allowed: 0,
    allowedExecuted: 0,
    deniedMutating: 0,
    compared: 0,
    comparedMultiStatement: 0,
    locked: 0,
  };

  const progress: FuzzProgress = { caseIndex: shard, sql: "" };

  let next = shard;
  while (next < runs) {
    const from = next;
    const to = Math.min(runs, from + BATCH_SIZE * shards);
    const stub = env.HRANA_DO.getByName(`fuzz-${from}`);
    let failure: FuzzFailure | null;
    try {
      const batch = await runInDurableObject(stub, (_instance, { storage }) =>
        runBatch(storage, { seed, from, to, step: shards }, stats, progress),
      );
      next = batch.next;
      failure = batch.failure;
    } catch (error) {
      failure = { ...progress, reason: `The Durable Object was reset: ${String(error)}` };
    }
    if (failure !== null) {
      const { caseIndex, sql, reason } = failure;
      throw new Error(
        [
          `Case ${caseIndex}: ${reason}`,
          `SQL: ${JSON.stringify(sql)}`,
          `Reproduce with: FUZZ_SEED=${seed} FUZZ_RUNS=${caseIndex + 1} pnpm test:fuzz`,
        ].join("\n"),
      );
    }
  }

  console.log(`FUZZ_SEED=${seed} shard ${shard + 1}/${shards}: ${JSON.stringify(stats)}`);
  expect(stats.cases).toBe(Math.max(0, Math.ceil((runs - shard) / shards)));
  if (runs < MIN_CASES_FOR_SHARES) return;
  expect(stats.deniedMutating).toBeGreaterThanOrEqual(stats.cases * MIN_MUTATING_SHARE);
  expect(stats.allowedExecuted).toBeGreaterThanOrEqual(stats.cases * MIN_ALLOWED_SHARE);
  expect(stats.comparedMultiStatement).toBeGreaterThan(0);
});
