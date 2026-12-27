import { HranaError, type HranaErrorCode, toErrorInfo } from "./errors";
import { redactTokens } from "./redact";

/**
 * Maximum size of a Hrana request body or WebSocket message. Leaves headroom below the 32 MiB RPC
 * message limit.
 */
export const MAX_REQUEST_BYTES = 15 * 1024 * 1024;

/** HTTP status of the errors that make a whole request fail. All other errors result in `500`. */
export const STATUS_BY_CODE: Partial<Record<HranaErrorCode, number>> = {
  PROTOCOL_ERROR: 400,
  BATON_INVALID: 400,
  AUTH_JWT_INVALID: 401,
  AUTH_JWT_EXPIRED: 401,
  AUTH_TOKEN_INACTIVE: 401,
  ACCESS_DENIED: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  REQUEST_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UPGRADE_REQUIRED: 426,
  RATE_LIMITED: 429,
};

/**
 * Creates the response for an error.
 *
 * The body is JSON for every protocol. Official clients read the error message only if the
 * `Content-Type` is exactly `application/json`, even when they otherwise use Protobuf.
 *
 * @param error - Value that was thrown.
 * @param headers - Additional response headers.
 * @returns A response whose status matches the error code, or `500` for unexpected errors.
 */
export function errorResponse(error: unknown, headers: Record<string, string> = {}): Response {
  const { message, code } = toErrorInfo(error);
  const status = STATUS_BY_CODE[code as HranaErrorCode] ?? 500;
  return Response.json(
    { message: redactTokens(message), code },
    {
      status,
      headers: status === 401 ? { "WWW-Authenticate": "Bearer", ...headers } : headers,
    },
  );
}

/**
 * Creates the response for an HTTP method that a path does not support.
 *
 * @param allowed - Methods that the path supports.
 * @returns A `405` response with an `Allow` header.
 */
export function methodNotAllowed(...allowed: string[]): Response {
  const error = new HranaError("METHOD_NOT_ALLOWED", `Expected method ${allowed.join(" or ")}`);
  return errorResponse(error, { Allow: allowed.join(", ") });
}

/**
 * Reads a request body of limited size.
 *
 * The limit applies to the bytes that arrive, because `Content-Length` may be missing or wrong.
 *
 * @param request - Request to read.
 * @param limit - Maximum number of bytes.
 * @returns The complete body.
 * @throws {@link HranaError} `REQUEST_TOO_LARGE` if the body exceeds the limit.
 */
export async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  const tooLarge = () =>
    new HranaError("REQUEST_TOO_LARGE", `Request body exceeds the limit of ${limit} bytes`);
  if (Number(request.headers.get("Content-Length") ?? 0) > limit) throw tooLarge();

  const chunks: Uint8Array[] = [];
  let length = 0;
  if (request.body !== null) {
    // Leaving the loop with an error cancels the rest of the body.
    for await (const chunk of request.body) {
      length += chunk.byteLength;
      if (length > limit) throw tooLarge();
      chunks.push(chunk);
    }
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
