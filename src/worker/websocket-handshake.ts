import { Buffer } from "node:buffer";
import type { HranaAuth } from "./auth/hrana-auth";
import { HranaError } from "./errors";

/** Prefix of the headers that only the edge Worker may send to a Durable Object. */
const INTERNAL_HEADER_PREFIX = "x-hrana-internal-";
const SESSION_HEADER = `${INTERNAL_HEADER_PREFIX}session`;

/** Result of the authentication at the edge, which the Durable Object relies on. */
export interface WebSocketSession {
  /** Access that the token in the URL grants. */
  readonly auth: HranaAuth;
  /** Hash of the token in the URL, as returned by {@link hashToken}. */
  readonly tokenHash: string;
}

/**
 * Computes a value that identifies a token but cannot be used in its place.
 *
 * @param token - Compact JWT.
 * @returns The SHA-256 hash in Base64.
 */
export async function hashToken(token: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Buffer.from(hash).toString("base64");
}

/**
 * Creates the request that hands an authenticated handshake over to a Durable Object.
 *
 * The URL of the new request does not contain the token, so it cannot end up in the logs of the
 * Durable Object.
 *
 * @param request - Upgrade request of the client.
 * @param auth - Access that the token in its URL grants, verified by the caller.
 * @param token - Token in the URL.
 * @returns The request for the `fetch()` handler of the Durable Object.
 */
export async function createHandshake(
  request: Request,
  auth: HranaAuth,
  token: string,
): Promise<Request> {
  const session: WebSocketSession = { auth, tokenHash: await hashToken(token) };
  const headers = new Headers(request.headers);
  // Clients must not be able to pass off their own headers as internal ones.
  for (const name of [...headers.keys()]) {
    if (name.startsWith(INTERNAL_HEADER_PREFIX)) headers.delete(name);
  }
  headers.set(SESSION_HEADER, JSON.stringify(session));
  return new Request(new URL(`/${auth.databaseUuid}`, request.url), { headers });
}

/**
 * Reads the session from a request that was created with {@link createHandshake}.
 *
 * @param request - Request that the Durable Object received.
 * @returns The session.
 * @throws {@link HranaError} `AUTH_JWT_INVALID` if the request was not authenticated.
 */
export function readHandshake(request: Request): WebSocketSession {
  const session = request.headers.get(SESSION_HEADER);
  if (session === null) {
    throw new HranaError("AUTH_JWT_INVALID", "API key is required");
  }
  return JSON.parse(session) as WebSocketSession;
}
