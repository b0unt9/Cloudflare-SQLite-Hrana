import { describeError } from "./redact";

/** Error codes of the server itself. `docs/protocol-compatibility.md` explains them to users. */
export const HRANA_ERROR_CODES = [
  /** The token is missing, malformed, wrongly signed, or issued for another database. */
  "AUTH_JWT_INVALID",
  /** The token's `exp` claim has passed. */
  "AUTH_JWT_EXPIRED",
  /** The token is correctly signed but is revoked, expired, or orphaned according to D1. */
  "AUTH_TOKEN_INACTIVE",
  /** The server lacks valid authentication settings. */
  "AUTH_MISCONFIGURED",
  /** Cloudflare Access did not vouch for the request. */
  "ACCESS_DENIED",
  /** The arguments do not match the statement parameters. */
  "ARGS_INVALID",
  /** An integer lies outside the range that JavaScript numbers represent exactly. */
  "INTEGER_OVERFLOW",
  /** The SQL text cannot be processed. */
  "SQL_PARSE_ERROR",
  /** The statement would let SQLite roll back the transaction that `workerd` owns. */
  "ROLLBACK_CONFLICT_NOT_SUPPORTED",
  /** No resource exists at the requested path. */
  "NOT_FOUND",
  /** The path exists but does not support the HTTP method. */
  "METHOD_NOT_ALLOWED",
  /** The path only accepts WebSocket connections. */
  "UPGRADE_REQUIRED",
  /** The client or the database has exceeded its request rate. */
  "RATE_LIMITED",
  /** The request body has the wrong `Content-Type`. */
  "UNSUPPORTED_MEDIA_TYPE",
  /** The request body exceeds the size limit. */
  "REQUEST_TOO_LARGE",
  /** An argument of a management operation is invalid. */
  "INVALID_INPUT",
  /** A management operation conflicts with the current state, such as a name that is in use. */
  "CONFLICT",
  /** Point-in-time recovery failed or is not available. */
  "PITR_FAILED",
  /** The message or request violates the Hrana protocol. */
  "PROTOCOL_ERROR",
  /** The baton is unknown, expired, already used, or belongs to another token. */
  "BATON_INVALID",
  /** The request follows the `close` request of its stream. */
  "STREAM_CLOSED",
  /** The cursor does not exist or was closed after being idle. */
  "CURSOR_NOT_FOUND",
  /** No SQL text is stored under the given `sql_id`. */
  "STORED_SQL_NOT_FOUND",
  /** The SQL text, or all stored SQL texts together, exceed the size that can be stored. */
  "STORED_SQL_TOO_LARGE",
  /** The SQL text contains no statement. */
  "SQL_NO_STATEMENT",
  /** The SQL text contains several statements where one is expected. */
  "SQL_MANY_STATEMENTS",
  /** A transaction would remain open after the request. */
  "INTERACTIVE_TX_NOT_SUPPORTED",
  /** The server does not implement `describe` requests. */
  "DESCRIBE_NOT_SUPPORTED",
  /** The result exceeds the limit for buffered responses. */
  "RESPONSE_TOO_LARGE",
  /** The result contains an infinite number, which JSON cannot represent. */
  "FLOAT_NOT_FINITE",
  /** The server failed unexpectedly. */
  "INTERNAL_ERROR",
] as const;

/**
 * Machine-readable error codes returned to clients.
 *
 * SQLite errors are named after their extended result code. `SQLITE_READONLY` also means that a
 * read-only token attempted a statement that is not known to be read-only.
 */
export type HranaErrorCode = (typeof HRANA_ERROR_CODES)[number] | `SQLITE_${string}`;

/** An error in the form that is sent to clients. */
export interface HranaErrorInfo {
  readonly message: string;
  readonly code: string;
}

/** An error that is safe to report to a client, with a stable {@link HranaErrorCode}. */
export class HranaError extends Error {
  override readonly name = "HranaError";

  /**
   * @param code - Stable machine-readable code.
   * @param message - Human-readable explanation. It must not contain secrets.
   */
  constructor(
    readonly code: HranaErrorCode,
    message: string,
  ) {
    super(message);
  }

  /**
   * Restores an error that was returned as a value, for example from an RPC.
   *
   * @param info - Message and code of the original error.
   * @returns An error with the same message and code.
   */
  static fromInfo({ code, message }: HranaErrorInfo): HranaError {
    return new HranaError(code as HranaErrorCode, message);
  }
}

/**
 * Converts anything that was thrown into an error that can be sent to a client.
 *
 * Unexpected errors are logged and replaced with a generic message, because their own message could
 * reveal internal details.
 *
 * @param error - Value that was thrown.
 * @returns The error to report.
 */
export function toErrorInfo(error: unknown): HranaErrorInfo {
  if (error instanceof HranaError) return { message: error.message, code: error.code };
  console.error("Unexpected error", describeError(error));
  return { message: "Internal server error", code: "INTERNAL_ERROR" };
}
