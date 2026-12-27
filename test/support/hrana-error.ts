import { expect } from "vitest";
import { HranaError, type HranaErrorCode } from "../../src/worker/errors";

/** Asserts that a function throws, or a promise rejects with, a HranaError with the given code. */
export async function expectHranaError(action: () => unknown, code: HranaErrorCode): Promise<void> {
  let error: unknown;
  try {
    await action();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(HranaError);
  expect((error as HranaError).code).toBe(code);
}
