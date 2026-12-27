import type { HranaDurableObject } from "./durable-object/hrana-durable-object";

/** Bindings available to the Worker and its Durable Objects, as declared in `wrangler.jsonc`. */
export interface Env {
  /** D1 database that stores database records and API token metadata. */
  readonly METADATA_DB: D1Database;
  /** Namespace of SQLite-backed Durable Objects, one per logical database. */
  readonly HRANA_DO: DurableObjectNamespace<HranaDurableObject>;
  /** Secret that signs Hrana API tokens. Must be at least 32 bytes long. */
  readonly JWT_SECRET?: string;
  /** Deployment environment. Only `"development"` can enable the Access bypass. */
  readonly ENVIRONMENT?: string;
  /** Cloudflare Access team domain, such as `example.cloudflareaccess.com`. */
  readonly ACCESS_TEAM_DOMAIN?: string;
  /** Audience tag of the Access application. The GraphQL API stays closed while it is empty. */
  readonly ACCESS_AUD?: string;
  /** Set to `"true"` to skip Access verification during local development. */
  readonly ACCESS_DEV_BYPASS?: string;

  // The bindings are optional, because a limit without one is simply not enforced. All switches are
  // on unless they are set to "false", "0" or "off".

  /** Limits Hrana over HTTP by client address. */
  readonly HTTP_IP_RATE_LIMITER?: RateLimit;
  /** Limits Hrana over HTTP by database. */
  readonly HTTP_DB_RATE_LIMITER?: RateLimit;
  /** Limits WebSocket handshakes by client address. */
  readonly WS_IP_RATE_LIMITER?: RateLimit;
  /** Limits WebSocket handshakes by database. */
  readonly WS_DB_RATE_LIMITER?: RateLimit;
  /** Switch for {@link HTTP_IP_RATE_LIMITER}. */
  readonly HTTP_IP_RATE_LIMIT_ENABLED?: string;
  /** Switch for {@link HTTP_DB_RATE_LIMITER}. */
  readonly HTTP_DB_RATE_LIMIT_ENABLED?: string;
  /** Switch for {@link WS_IP_RATE_LIMITER}. */
  readonly WS_IP_RATE_LIMIT_ENABLED?: string;
  /** Switch for {@link WS_DB_RATE_LIMITER}. */
  readonly WS_DB_RATE_LIMIT_ENABLED?: string;
}
