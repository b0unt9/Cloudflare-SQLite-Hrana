/**
 * Creates a rate limiter with a low threshold for tests.
 *
 * It has no time window, so that the result does not depend on when a test runs.
 *
 * @param limit - Number of calls that succeed for each key.
 */
export function createRateLimiter(limit: number) {
  const calls = new Map<string, number>();
  const limiter: RateLimit = {
    async limit({ key }) {
      const count = (calls.get(key) ?? 0) + 1;
      calls.set(key, count);
      return { success: count <= limit };
    },
  };
  return {
    ...limiter,
    /** Number of calls by key. */
    calls,
  };
}
