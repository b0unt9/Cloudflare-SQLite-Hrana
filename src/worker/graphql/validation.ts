import { HranaError } from "../errors";

const MAX_NAME_LENGTH = 64;

/**
 * Creates the error for an invalid argument.
 *
 * @param message - Explanation for the user.
 * @returns An `INVALID_INPUT` error for the caller to throw.
 */
export function invalidInput(message: string): HranaError {
  return new HranaError("INVALID_INPUT", message);
}

/**
 * Checks the name of a database or token.
 *
 * @param name - Name as entered by the user.
 * @returns The name without surrounding whitespace.
 * @throws {@link HranaError} `INVALID_INPUT` if it is empty, too long, or contains control characters.
 */
export function parseName(name: string): string {
  const trimmed = name.trim();
  const { length } = [...trimmed];
  if (length < 1 || length > MAX_NAME_LENGTH || /\p{Cc}/u.test(trimmed)) {
    throw invalidInput(
      `The name must have 1 to ${MAX_NAME_LENGTH} characters and no control characters`,
    );
  }
  return trimmed;
}
