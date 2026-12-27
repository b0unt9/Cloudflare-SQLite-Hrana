import type { Env } from "./env";
import { handleRequest } from "./router";

export { HranaDurableObject } from "./durable-object/hrana-durable-object";

/** Edge entry point for every request that the static asset router does not serve. */
export default {
  fetch(request, env, ctx): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
