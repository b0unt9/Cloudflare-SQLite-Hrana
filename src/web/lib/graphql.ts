/** An error reported by the management API, or a failure to reach it. */
export class ApiError extends Error {
  override readonly name = "ApiError";

  /**
   * Creates an error whose message can be shown to the user.
   *
   * @param message - Explanation for the user.
   * @param code - Error code of the management API, or one that describes a failed request, such as
   * `NETWORK_ERROR`.
   */
  constructor(
    message: string,
    /** Machine-readable code, such as `CONFLICT`. */
    readonly code: string,
  ) {
    super(message);
  }
}

interface GraphqlResponse<T> {
  readonly data?: T | null;
  readonly errors?: readonly { message: string; extensions?: { code?: string } }[];
}

/**
 * Sends an operation to the management API.
 *
 * @param query - GraphQL document with a single operation.
 * @param variables - Values of its variables.
 * @returns The data of the response.
 * @throws {@link ApiError} if the request or any part of the operation fails.
 */
export async function request<T>(query: string, variables: object = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch("/dashboard/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      // Cloudflare Access redirects to its login page once the session has ended.
      redirect: "manual",
    });
  } catch {
    throw new ApiError("Could not reach the server. Check your connection.", "NETWORK_ERROR");
  }
  if (response.type === "opaqueredirect" || response.status === 403) {
    throw new ApiError("Your session has ended. Reload the page to sign in.", "SESSION_ENDED");
  }

  let body: GraphqlResponse<T> & { message?: string; code?: string };
  try {
    body = await response.json();
  } catch {
    throw new ApiError(`The server responded with status ${response.status}.`, "INVALID_RESPONSE");
  }
  if (!response.ok) {
    throw new ApiError(body.message ?? "The request failed.", body.code ?? "REQUEST_FAILED");
  }
  const [error] = body.errors ?? [];
  if (error !== undefined) {
    throw new ApiError(error.message, error.extensions?.code ?? "GRAPHQL_ERROR");
  }
  if (!body.data) throw new ApiError("The server returned no data.", "INVALID_RESPONSE");
  return body.data;
}
