/**
 * Matches compact JWTs that are a path segment, as in WebSocket URLs, or that stand on their own.
 *
 * The host of a URL also consists of segments with dots, so the slashes of `https://` do not count
 * as the start of a path. Every JWT starts with `eyJ`, which is the encoding of `{"`.
 */
const TOKEN = /((?<!:\/)\/|\b(?=eyJ))[\w-]+\.[\w-]+\.[\w-]+/g;

/**
 * Removes API tokens from a text that is about to be logged or sent to a client.
 *
 * @param text - Text that may contain the URL of a WebSocket connection.
 * @returns The text with every token replaced by `<REDACTED_TOKEN>`.
 * @example
 * ```ts
 * redactTokens("GET /eyJhbGciOiJIUzI1NiJ9.e30.c2ln"); // "GET /<REDACTED_TOKEN>"
 * ```
 */
export function redactTokens(text: string): string {
  return text.replace(TOKEN, (_match, prefix: string) => `${prefix}<REDACTED_TOKEN>`);
}

/**
 * Describes an unexpected error for the logs.
 *
 * Errors must not be logged as objects, because their message, stack trace or cause could contain
 * the URL of a request and thereby an API token.
 *
 * @param error - Value that was thrown.
 * @returns The stack trace of the error and of its cause, without API tokens.
 */
export function describeError(error: unknown): string {
  const describe = (value: unknown) =>
    value instanceof Error ? (value.stack ?? String(value)) : String(value);
  const cause = error instanceof Error ? error.cause : undefined;
  const text = describe(error);
  return redactTokens(cause === undefined ? text : `${text}\nCaused by: ${describe(cause)}`);
}
