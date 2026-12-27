import { type ExecutionResult, GraphQLError, graphql } from "graphql";
import { verifyAccessRequest } from "../auth/access-jwt";
import type { Env } from "../env";
import { HranaError, toErrorInfo } from "../errors";
import { JsonReader } from "../hrana/json-reader";
import { readBody } from "../http";
import {
  type ApiTokenFilter,
  createApiToken,
  listApiTokens,
  revokeApiToken,
  rotateApiToken,
} from "./api-tokens";
import {
  createDatabase,
  deleteDatabase,
  getDatabase,
  getSummary,
  listDatabases,
  resetDatabase,
} from "./databases";
import type { PageArgs } from "./pagination";
import { restoreDatabase, undoRestore } from "./restore";
import { createSchema } from "./schema";

const MAX_REQUEST_BYTES = 256 * 1024;

// The router loads this module on the first request to the management API, so the schema is not
// built for Workers that only serve database requests.
const schema = createSchema();

/** Resolvers of the `Query` and `Mutation` types. GraphQL has already checked the argument types. */
const rootValue = {
  summary: (_args: unknown, env: Env) => getSummary(env),
  databases: (args: Parameters<typeof listDatabases>[1], env: Env) => listDatabases(env, args),
  database: ({ uuid }: { uuid: string }, env: Env) => getDatabase(env, uuid),
  apiTokens: (args: PageArgs & { filter?: ApiTokenFilter }, env: Env) => listApiTokens(env, args),

  createDatabase: ({ input }: { input: Parameters<typeof createDatabase>[1] }, env: Env) =>
    createDatabase(env, input),
  resetDatabase: ({ uuid }: { uuid: string }, env: Env) => resetDatabase(env, uuid),
  deleteDatabase: ({ uuid }: { uuid: string }, env: Env) => deleteDatabase(env, uuid),
  createApiToken: ({ input }: { input: Parameters<typeof createApiToken>[1] }, env: Env) =>
    createApiToken(env, input),
  rotateApiToken: (args: { jti: string; gracePeriodSeconds: number }, env: Env) =>
    rotateApiToken(env, args.jti, args.gracePeriodSeconds),
  revokeApiToken: ({ jti }: { jti: string }, env: Env) => revokeApiToken(env, jti),
  restoreDatabasePitr: ({ input }: { input: Parameters<typeof restoreDatabase>[1] }, env: Env) =>
    restoreDatabase(env, input),
  undoDatabasePitr: ({ databaseUuid }: { databaseUuid: string }, env: Env) =>
    undoRestore(env, databaseUuid),
};

/** Adds an error code and hides the details of unexpected errors. */
function formatError(error: GraphQLError): GraphQLError {
  const { originalError, nodes, path } = error;
  // Errors without an original error describe a mistake in the request, such as invalid syntax.
  if (originalError === undefined || originalError instanceof GraphQLError) return error;
  const { message, code } = toErrorInfo(originalError);
  return new GraphQLError(message, { nodes, path, extensions: { code } });
}

function parseBody(body: Uint8Array) {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new HranaError("PROTOCOL_ERROR", "Request body is not valid JSON");
  }
  const reader = new JsonReader(json, "body");
  return {
    source: reader.string("query"),
    operationName: reader.optionalString("operationName"),
    variableValues: reader.has("variables") ? reader.record("variables") : {},
  };
}

/**
 * Handles a `POST /dashboard/graphql` request.
 *
 * @param request - Incoming request.
 * @param env - Worker bindings.
 * @param ctx - Keeps the operation running if the client disconnects.
 * @returns The GraphQL response. Its status is `200` even if the operation failed.
 * @throws {@link HranaError} if Cloudflare Access does not vouch for the request, or if its body is
 * not a GraphQL request in JSON.
 */
export async function handleGraphqlRequest(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  await verifyAccessRequest(request, env);
  // Other content types can be sent across origins without a preflight request.
  const contentType = request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new HranaError("UNSUPPORTED_MEDIA_TYPE", "Expected Content-Type application/json");
  }
  const operation = parseBody(await readBody(request, MAX_REQUEST_BYTES));
  const execution = graphql({ schema, rootValue, contextValue: env, ...operation });
  // Cloudflare cancels a request when its client disconnects. Operations with several steps must not
  // stop halfway: a scheduled restoration, for example, would remain armed until some later restart.
  ctx.waitUntil(execution.catch(() => {}));
  const { data, errors }: ExecutionResult = await execution;
  // Responses may contain a JWT, which must not be stored anywhere.
  return Response.json(
    { ...(data === undefined ? {} : { data }), ...(errors && { errors: errors.map(formatError) }) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
