import type { HranaDurableObject } from "../durable-object/hrana-durable-object";
import type { Env } from "../env";
import { describeError } from "../redact";

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 50;

/**
 * Calls the Durable Object of a database and retries transient failures.
 *
 * @param env - Worker bindings.
 * @param uuid - UUID of the database.
 * @param call - Idempotent operation to perform.
 * @param locationHint - Preferred region if this call creates the Durable Object.
 * @returns The result of the operation.
 * @throws The error of the last attempt.
 */
export async function callDatabase<T>(
  env: Env,
  uuid: string,
  call: (stub: DurableObjectStub<HranaDurableObject>) => Promise<T>,
  locationHint?: DurableObjectLocationHint,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      // A stub may be unusable after an error, so every attempt needs a new one.
      return await call(env.HRANA_DO.getByName(uuid, locationHint ? { locationHint } : {}));
    } catch (error) {
      if (attempt === MAX_ATTEMPTS) throw error;
      await scheduler.wait(RETRY_DELAY_MS * 2 ** attempt);
    }
  }
}

/**
 * Performs a step that must not make the whole operation fail.
 *
 * @param step - Step to perform.
 * @param warning - Explanation for the user in case the step fails.
 * @returns The warning, or `null` if the step succeeded.
 */
export async function warnOnFailure(
  step: () => Promise<unknown>,
  warning: string,
): Promise<string | null> {
  try {
    await step();
    return null;
  } catch (error) {
    console.error(warning, describeError(error));
    return warning;
  }
}
