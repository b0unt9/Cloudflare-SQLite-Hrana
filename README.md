# Cloudflare-SQLite-Hrana

An open-source [libSQL](https://github.com/tursodatabase/libsql) server that runs on your own Cloudflare account. It speaks the Hrana 2 and 3 protocols over HTTP and WebSocket, so the official `@libsql/client` works with it. Every database is a SQLite database in its own [Durable Object](https://developers.cloudflare.com/durable-objects/), and a web dashboard manages databases, API keys and point-in-time recovery.

Everything is deployed as a single Cloudflare Worker on a single domain.

## Features

- **Hrana 2 and 3** with JSON and Protobuf encodings, over HTTP and hibernating WebSockets
- **Atomic batches** with `BEGIN`, `COMMIT`, `ROLLBACK` and nested savepoints, including `client.batch()`, `client.migrate()` and `client.executeMultiple()`
- **Streaming cursors** for results of any size
- **Read-only API keys**, enforced by an allowlist that is tested against real SQLite with 60,000 generated inputs per run
- **Key rotation without downtime**, with a grace period of up to seven days
- **Point-in-time recovery** to any moment in the last 30 days, with undo
- **Rate limits** per client and per database, enforced before a request reaches D1 or a database
- **Dashboard and GraphQL API** behind Cloudflare Access

Interactive transactions (`client.transaction()`) are not supported, because Durable Objects do not allow a transaction to stay open between requests. Use `client.batch()` instead. See [Protocol compatibility](docs/protocol-compatibility.md) for all differences from other servers.

## Architecture

```mermaid
flowchart LR
  client["libSQL client"]
  browser["Browser"]

  subgraph domain["db.domain.com"]
    waf["WAF rules"]
    access["Cloudflare Access"]
    subgraph worker["Single Cloudflare Worker"]
      assets["Static assets<br/>/dashboard/*"]
      router["Router<br/>/v2, /v3, /v3-protobuf, /API_KEY"]
      graphql["GraphQL API<br/>/dashboard/graphql"]
    end
  end

  d1[("D1<br/>databases and API keys")]
  durable[("Durable Objects<br/>one SQLite database each")]

  client -- "HTTP or WebSocket" --> waf --> router
  browser --> waf
  waf -- "/dashboard" --> access
  access --> assets
  access --> graphql
  router -- "verify API key" --> d1
  router -- "RPC or WebSocket" --> durable
  graphql --> d1
  graphql -- "manage" --> durable
```

- The router verifies an API key's signature before it queries D1, so forged keys cause no billed reads. Only clients with an active key can reach a Durable Object.
- Dashboard files are served without invoking the Worker.
- The GraphQL schema is only loaded when the dashboard is used.

## Quickstart

You need [Node.js](https://nodejs.org/) 22.19 or later and [pnpm](https://pnpm.io/) 10.

### Run it locally

```sh
pnpm install
cp .dev.vars.example .dev.vars
```

Set `JWT_SECRET` in `.dev.vars` to a random value of at least 32 bytes, such as the output of `openssl rand -base64 48`. Then start the server:

```sh
pnpm dev
```

Open <http://localhost:8787/dashboard>, create a database, and create an API key for it.

To work on the dashboard, keep `pnpm dev` running and start `pnpm dev:web` in a second terminal. It hot-reloads UI changes.

Point-in-time recovery is not available locally. It requires a deployed Worker.

### Deploy it

1. Add your domain and your Cloudflare Access team domain to `wrangler.jsonc`. The domain must belong to a zone in your Cloudflare account.

   ```jsonc
   "routes": [{ "pattern": "db.domain.com", "custom_domain": true }],
   "vars": {
     "ENVIRONMENT": "production",
     "ACCESS_TEAM_DOMAIN": "your-team.cloudflareaccess.com",
     "ACCESS_AUD": ""
   },
   ```

2. Deploy. This builds the dashboard, creates the D1 database if necessary, uploads the Worker, and applies database migrations. Note the `run`: `pnpm deploy` is a different, built-in command.

   ```sh
   pnpm run deploy
   ```

   Wrangler may add the ID of the new D1 database to `wrangler.jsonc`. You can keep that change.

3. Set the secret that signs API keys. Until then, the server rejects every key.

   ```sh
   pnpm wrangler secret put JWT_SECRET
   ```

4. Protect the dashboard with Cloudflare Access, set `ACCESS_AUD`, and deploy again. Follow the [security guide](docs/security-and-waf.md). The management API rejects every request until this is done.

5. Optional: [redirect `/` to the dashboard](docs/security-and-waf.md#redirect-rule-for-the-root-path) with a free redirect rule. Without it, the Worker redirects these requests itself, and each of them counts as an invocation.

To update an existing installation, run `pnpm run deploy` again.

## Connect

The API key determines the database. Over HTTP, pass it as `authToken`:

```ts
import { createClient } from "@libsql/client";

const client = createClient({
  url: "https://db.domain.com",
  authToken: process.env.DATABASE_TOKEN,
});

await client.batch(
  [
    "CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, name TEXT)",
    { sql: "INSERT INTO users (name) VALUES (?)", args: ["Ada"] },
  ],
  "write",
);
const { rows } = await client.execute("SELECT * FROM users");
```

Over WebSocket, the API key is the URL path, so the whole URL is a secret and `authToken` is not needed:

```ts
const client = createClient({
  url: "wss://db.domain.com/<YOUR_API_TOKEN>",
});
```

Requests and new connections are [rate limited](docs/security-and-waf.md#rate-limits), with much higher limits for HTTP. Applications that start often and run only a few queries, such as serverless functions, should use HTTP.

### Use `bigint` for integers

`@libsql/client` sends every JavaScript `number` as a floating-point value, even a whole number. This matters wherever SQLite distinguishes the two, such as in divisions. Pass a `bigint` to bind an integer:

```ts
await client.execute({ sql: "SELECT ? / ?", args: [5, 2] }); // 2.5
await client.execute({ sql: "SELECT ? / ?", args: [5n, 2n] }); // 2
```

## Development

| Command | Purpose |
|---|---|
| `pnpm typecheck` | Type-check the Worker, dashboard and tests |
| `pnpm lint` | Check formatting and lint rules with Biome |
| `pnpm lint:fix` | Fix formatting and lint errors |
| `pnpm test` | Build the dashboard, then run all unit, integration and end-to-end tests |
| `pnpm test:fuzz` | Fuzz the SQL processor against real SQLite |
| `pnpm proto:generate` | Regenerate the Protobuf modules from `proto/` |
| `pnpm deploy:dry-run` | Bundle the Worker without deploying it |

Tests run in `workerd`, the Cloudflare Workers runtime, with real D1 and Durable Object storage. The end-to-end tests connect the official clients to a running Worker.

### Fuzzing

`pnpm test:fuzz` generates 60,000 SQL inputs and executes them in Durable Object SQLite. It fails if the read-only guard permits any statement that modifies the database, or if splitting an input into statements changes its effect. A failure prints the command that reproduces it:

```sh
FUZZ_SEED=1234 FUZZ_RUNS=5678 pnpm test:fuzz
```

`FUZZ_SEED` selects the inputs, and `FUZZ_RUNS` sets their number. The default seed is fixed, so use other seeds to explore new inputs. In PowerShell, set the variables with `$env:FUZZ_SEED = 1234`.

## Documentation

- [Protocol compatibility](docs/protocol-compatibility.md): supported features, transactions, limits and error codes
- [GraphQL API](docs/graphql-api.md): managing databases and API keys from scripts
- [Security and WAF](docs/security-and-waf.md): Cloudflare Access, firewall rules, rate limits and key rotation

## License

[MIT](LICENSE)
