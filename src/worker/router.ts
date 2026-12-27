import { authorizeHranaClaims } from "./auth/hrana-auth";
import { verifyHranaJwt } from "./auth/hrana-jwt";
import type { Env } from "./env";
import { HranaError } from "./errors";
import { getCodec } from "./hrana/codec";
import type { HranaProtocol } from "./hrana/protocol";
import { errorResponse, MAX_REQUEST_BYTES, methodNotAllowed, readBody } from "./http";
import { enforceRateLimit, getClientKey } from "./rate-limit";
import { createHandshake } from "./websocket-handshake";

/** Paths that clients request without a token to find out which protocols are supported. */
export const VERSION_PATHS = new Set(["/v2", "/v3", "/v3-protobuf"]);

/** Protocol and kind of the endpoints that execute SQL. */
export const HRANA_ENDPOINTS = new Map<
  string,
  { protocol: HranaProtocol; kind: "pipeline" | "cursor" }
>([
  ["/v2/pipeline", { protocol: "hrana2", kind: "pipeline" }],
  ["/v3/pipeline", { protocol: "hrana3", kind: "pipeline" }],
  ["/v3/cursor", { protocol: "hrana3", kind: "cursor" }],
  ["/v3-protobuf/pipeline", { protocol: "hrana3-protobuf", kind: "pipeline" }],
  ["/v3-protobuf/cursor", { protocol: "hrana3-protobuf", kind: "cursor" }],
]);

/** Path of the WebSocket endpoint, which is the API token itself: a compact JWT with three parts. */
const API_TOKEN_PATH = /^\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

const PREFLIGHT_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

/**
 * Handles every request that the static asset router does not serve.
 *
 * @param request - Incoming request.
 * @param env - Worker bindings.
 * @param ctx - Extends the lifetime of the Worker for operations that must not be interrupted.
 * @returns The response. Errors are reported as JSON and never thrown.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  let response: Response;
  try {
    response = await route(request, env, ctx, pathname);
  } catch (error) {
    response = errorResponse(error);
  }
  // The headers of a WebSocket handshake have no effect on a browser and must stay untouched.
  if (response.webSocket) return response;

  // Responses of a Durable Object have immutable headers.
  const result = new Response(response.body, response);
  result.headers.set("X-Content-Type-Options", "nosniff");
  // Hrana clients authenticate with a token instead of cookies, so any origin may use the API. The
  // dashboard relies on cookies, or on nothing at all in development, and stays same-origin.
  if (!isDashboardPath(pathname)) result.headers.set("Access-Control-Allow-Origin", "*");
  return result;
}

function isDashboardPath(pathname: string): boolean {
  return pathname === "/dashboard" || pathname.startsWith("/dashboard/");
}

async function route(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  pathname: string,
): Promise<Response> {
  const { method } = request;
  if (method === "OPTIONS") {
    const headers = isDashboardPath(pathname) ? {} : PREFLIGHT_HEADERS;
    return new Response(null, { status: 204, headers });
  }
  // A Cloudflare redirect rule can do the same without invoking the Worker.
  const isRead = method === "GET" || method === "HEAD";
  if (pathname === "/" && isRead && !request.headers.has("Upgrade")) {
    return new Response(null, { status: 302, headers: { Location: "/dashboard" } });
  }

  if (VERSION_PATHS.has(pathname)) {
    if (method !== "GET") return methodNotAllowed("GET");
    await enforceRateLimit(env, "HTTP_IP", getClientKey(request));
    return new Response(null, { status: 200 });
  }

  const endpoint = HRANA_ENDPOINTS.get(pathname);
  if (endpoint !== undefined) {
    if (method !== "POST") return methodNotAllowed("POST");
    await enforceRateLimit(env, "HTTP_IP", getClientKey(request));
    return endpoint.kind === "pipeline"
      ? executePipeline(request, env, endpoint.protocol)
      : openCursor(request, env, endpoint.protocol);
  }

  if (pathname === "/dashboard/graphql") {
    if (method !== "POST") return methodNotAllowed("POST");
    // Loading this module on demand keeps it out of the cold start of database requests.
    const { handleGraphqlRequest } = await import("./graphql/handler");
    return handleGraphqlRequest(request, env, ctx);
  }

  const token = API_TOKEN_PATH.exec(pathname)?.[1];
  if (token !== undefined) {
    if (method !== "GET") return methodNotAllowed("GET");
    return connectWebSocket(request, env, token);
  }
  throw new HranaError("NOT_FOUND", "Not found");
}

/**
 * Authenticates a Hrana HTTP request, reads its body, and finds the Durable Object of its database.
 *
 * The signature is verified first, so that clients without a token cannot make the Worker buffer a
 * large body or query D1. D1 is queried last, because a client can take any amount of time to send the
 * body. If the token is revoked in the meantime, the request must fail.
 *
 * Only requests with a valid signature count towards the limit of a database. Otherwise anyone could
 * lock out its clients with forged tokens.
 */
async function receive(request: Request, env: Env) {
  const token = /^Bearer +(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (token === undefined) {
    throw new HranaError("AUTH_JWT_INVALID", "API key is required");
  }
  const claims = await verifyHranaJwt(token, env.JWT_SECRET);
  await enforceRateLimit(env, "HTTP_DB", claims.db_uuid);
  const body = await readBody(request, MAX_REQUEST_BYTES);
  const auth = await authorizeHranaClaims(env, claims);
  return { auth, body, stub: env.HRANA_DO.getByName(auth.databaseUuid) };
}

async function executePipeline(
  request: Request,
  env: Env,
  protocol: HranaProtocol,
): Promise<Response> {
  const { auth, body, stub } = await receive(request, env);
  const codec = getCodec(protocol);
  const result = await stub.executePipeline(codec.decodePipelineRequest(body), auth, protocol);
  if (!result.ok) return errorResponse(HranaError.fromInfo(result.error));
  return new Response(codec.encodePipelineResponse(result.response), {
    headers: { "Content-Type": codec.contentType },
  });
}

async function openCursor(request: Request, env: Env, protocol: HranaProtocol): Promise<Response> {
  const { auth, body, stub } = await receive(request, env);
  const codec = getCodec(protocol);
  const result = await stub.openCursor(codec.decodeCursorRequest(body), auth, protocol);
  if (!result.ok) return errorResponse(HranaError.fromInfo(result.error));
  return new Response(result.body, { headers: { "Content-Type": codec.cursorContentType } });
}

/**
 * Authenticates a WebSocket handshake and hands it over to the Durable Object of the database.
 *
 * Every check happens before the Durable Object is involved, so only clients with an active token can
 * wake it up or occupy one of its connections.
 */
async function connectWebSocket(request: Request, env: Env, token: string): Promise<Response> {
  await enforceRateLimit(env, "WS_IP", getClientKey(request));
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    const error = new HranaError("UPGRADE_REQUIRED", "Expected a WebSocket upgrade");
    return errorResponse(error, { Upgrade: "websocket" });
  }
  const claims = await verifyHranaJwt(token, env.JWT_SECRET);
  await enforceRateLimit(env, "WS_DB", claims.db_uuid);
  const auth = await authorizeHranaClaims(env, claims);
  const handshake = await createHandshake(request, auth, token);
  return env.HRANA_DO.getByName(auth.databaseUuid).fetch(handshake);
}
