# Database specification for application developers

This document tells you how to write application code against this database. It is self-contained.

The database is SQLite, served by a libSQL-compatible server over the Hrana 2 and 3 protocols. Use the
official `@libsql/client`. It is **not** Turso or `sqld`, and some libSQL features are missing. Where
this document differs from what you know about libSQL, follow this document.

## Rules

1. **Never call `client.transaction()`**, and never send `BEGIN` and `COMMIT` in separate calls. Both
   fail with `INTERACTIVE_TX_NOT_SUPPORTED`. Use `client.batch()` for atomic work.
2. **Bind whole numbers as `bigint`** (`5n`). A JavaScript `number` is always sent as floating point.
3. **Pass exactly one statement** to `execute()` and to each step of `batch()`. Use `executeMultiple()`
   for scripts.
4. **Pass exactly the arguments that the SQL uses.** Missing and unused arguments both fail.
5. **Never use `ROLLBACK` as a conflict resolution** (`INSERT OR ROLLBACK`, `ON CONFLICT ROLLBACK`,
   `RAISE(ROLLBACK, ...)`). Use `ABORT`, `FAIL`, `IGNORE` or `REPLACE`.
6. **Store integers beyond ±(2^53 - 1) as `TEXT`**, such as snowflake IDs. They cannot be bound, and
   they are rounded in results.
7. **Keep the API key on the server.** Never put it in browser code or logs. A WebSocket URL contains
   the key, so the whole URL is a secret.

## Connect

The API key selects the database, so there is no database name to configure. `db.domain.com` stands for
the host of the deployment.

| Transport | URL | API key | Use for |
|---|---|---|---|
| HTTP | `https://db.domain.com` | `authToken` | Default. Serverless functions and short-lived processes |
| WebSocket | `wss://db.domain.com/<API key>` | In the URL path; omit `authToken` | Long-running servers with many queries |

```ts
import { createClient } from "@libsql/client";

export const client = createClient({
  url: process.env.DATABASE_URL!, // https://db.domain.com
  authToken: process.env.DATABASE_TOKEN!,
});
```

Create one client per process and reuse it. Over WebSocket, opening a client for each request quickly
exceeds the rate limit for new connections.

## Query

```ts
// Positional arguments
const { rows } = await client.execute({
  sql: "SELECT id, name FROM users WHERE id = ?",
  args: [1n],
});

// Named arguments: `:name`, `@name` or `$name` in SQL, without the prefix in `args`
const user = await client.execute({
  sql: `INSERT INTO users (name, email) VALUES (:name, :email)
        ON CONFLICT (email) DO UPDATE SET name = excluded.name
        RETURNING id, name`,
  args: { name: "Ada", email: "ada@example.com" },
});

// A list of any length as one argument
await client.execute({
  sql: "SELECT * FROM users WHERE id IN (SELECT value FROM json_each(?))",
  args: [JSON.stringify([1, 2, 3])],
});
```

- `rowsAffected` is the number of rows changed by `INSERT`, `UPDATE`, `DELETE` or `REPLACE`, and `0`
  for other statements.
- Use `lastInsertRowid` only after an `INSERT` that added a row. After other writes, it can hold the ID
  of an earlier insert. `RETURNING` is the safer choice.
- Positional arguments fill only `?` and `?NNN`, never named parameters. `?2` on its own expects two
  arguments.

## Transactions

### Atomic writes

`client.batch()` runs all statements in one transaction. If one fails, everything is rolled back and
the call throws a `LibsqlBatchError`, whose `statementIndex` identifies the statement.

```ts
await client.batch(
  [
    { sql: "INSERT INTO users (name) VALUES (?)", args: ["Ada"] },
    // Refers to the row that the previous statement inserted
    { sql: "INSERT INTO posts (user_id, title) VALUES (last_insert_rowid(), ?)", args: ["Hello"] },
  ],
  "write",
);
```

Use `last_insert_rowid()` only within the same batch. All clients share one SQLite connection, so in a
separate call it may return the ID of another client's row.

### Replace read-then-write logic

Application code cannot run in the middle of a transaction. Move the decision into SQL instead:

- **Compute in the statement:** `SET balance = balance - ?`, not a value that was read earlier.
- **Let constraints abort the batch.** With `CHECK (balance >= 0)` on the table, this transfer either
  succeeds completely or fails with `SQLITE_CONSTRAINT_CHECK` and changes nothing:

  ```ts
  await client.batch(
    [
      { sql: "UPDATE accounts SET balance = balance - ? WHERE id = ?", args: [30n, 1n] },
      { sql: "UPDATE accounts SET balance = balance + ? WHERE id = ?", args: [30n, 2n] },
    ],
    "write",
  );
  ```

  An `UPDATE` that matches no row is not an error and does not abort the batch.
- **Use optimistic locking** if the application must compute the new value. Read the row with its
  version, then write conditionally. If `rowsAffected` is `0`, another client was faster: read again
  and retry.

  ```ts
  const { rowsAffected } = await client.execute({
    sql: "UPDATE documents SET body = ?, version = version + 1 WHERE id = ? AND version = ?",
    args: [body, id, version], // `id` and `version` as bigint
  });
  ```

### Scripts

`client.executeMultiple()` runs several statements without arguments and returns no rows. It is **not
atomic by itself**: statements before a failure stay committed. Include `BEGIN;` and `COMMIT;` in the
script to make it atomic. Savepoints also work within a single batch or script, up to 100 levels deep.

### ORMs and query builders

Anything that opens an interactive transaction fails, including the usual `db.transaction(...)`
callbacks. Use the batch API of the library, or call `client.batch()` directly.

## Schema and migrations

- Run migrations with `client.migrate([...])`. It is atomic and disables foreign keys while it runs, so
  tables can be rebuilt. `client.batch()` suffices for changes that do not rebuild a table.
- Foreign keys are enforced by default. There is no need for `PRAGMA foreign_keys = ON`.
- Avoid deferred foreign keys (`DEFERRABLE INITIALLY DEFERRED`). Every commit then checks all rows of
  the tables with foreign keys, which is slow and billed as row reads.
- Connection settings last only until the end of the request. Put such a `PRAGMA` into the same batch or
  script as the statements that need it. This applies to `foreign_keys`, `defer_foreign_keys`,
  `recursive_triggers`, `case_sensitive_like`, `ignore_check_constraints`, `legacy_alter_table` and
  `reverse_unordered_selects`.
- The declared type of a result column (`decltype`, `columnTypes`) is not available. To inspect a table,
  query `SELECT name, type FROM pragma_table_info('users')`.

## Values

| JavaScript argument | Stored as | Notes |
|---|---|---|
| `bigint` | `INTEGER` | Beyond ±(2^53 - 1): `INTEGER_OVERFLOW` |
| `number` | `REAL` | Even whole numbers; see below |
| `boolean` | `INTEGER` | `1` or `0`, and returned as a number |
| `string` | `TEXT` | Any Unicode text |
| `Uint8Array`, `ArrayBuffer` | `BLOB` | Returned as `ArrayBuffer` |
| `null` | `NULL` | |

Why `bigint` matters for whole numbers:

- `SELECT ? / ?` returns `2.5` for `[5, 2]`, but `2` for `[5n, 2n]`.
- `5` becomes the text `"5.0"` in a `TEXT` column, and `5n` becomes `"5"`.
- A column declared `INTEGER` converts `5` to an integer, so it is safe there.

In results:

- Integers are returned as `number`. Set `intMode: "bigint"` in `createClient()` to receive `bigint`.
- Integers beyond ±(2^53 - 1) are rounded without an error. Read them with `CAST(column AS TEXT)`.
- Whole floating-point numbers such as `5.0` are returned as integers.
- A statement that returns an infinite number fails with `FLOAT_NOT_FINITE`.

SQL text must not contain NUL characters.

## Read-only API keys

A key can be read-only. Anything that is not known to be safe then fails with `SQLITE_READONLY`.
Permitted are:

- `SELECT`, `VALUES` and `WITH ... SELECT`, but not `WITH ... VALUES`
- `EXPLAIN` of a permitted statement
- `BEGIN`, `COMMIT`, `ROLLBACK` and savepoints within one request, so `client.batch([...], "read")` works
- Pragmas that inspect the schema, such as `PRAGMA table_info(users)`, without assignments

## Limits

| Limit | Value |
|---|---|
| Request body or WebSocket message | 15 MiB |
| Results of one request or one transaction | About 16 MiB |
| Length of a statement | 100 KB |
| Distinct parameters per statement | 100 |
| HTTP requests per client address (default) | 600 per 60 seconds |
| HTTP requests per database (default) | 2000 per 60 seconds |
| New WebSocket connections per client address (default) | 20 per 60 seconds |
| New WebSocket connections per database (default) | 60 per 60 seconds |

- Queries over an open WebSocket connection are not rate limited. The operator can change the rate
  limits.
- For bulk inserts, send one `INSERT` per row in a batch, or stay within 100 parameters per statement.
  A batch counts as one request, so it also saves rate limit.
- Paginate large results, preferably by key: `WHERE id > ? ORDER BY id LIMIT 100`.

## Errors

`@libsql/client` throws a `LibsqlError` with the code in `error.code`. Errors of SQLite use the extended
result code, such as `SQLITE_CONSTRAINT_UNIQUE`.

```ts
import { LibsqlError } from "@libsql/client";

try {
  await client.execute({ sql: "INSERT INTO users (name, email) VALUES (?, ?)", args: [name, email] });
} catch (error) {
  if (error instanceof LibsqlError && error.code === "SQLITE_CONSTRAINT_UNIQUE") {
    // The email address is already in use.
  } else {
    throw error;
  }
}
```

| Code | Cause and remedy |
|---|---|
| `INTERACTIVE_TX_NOT_SUPPORTED` | A transaction was still open at the end of the request. Use `client.batch()`. |
| `ARGS_INVALID` | The arguments do not match the parameters. |
| `INTEGER_OVERFLOW` | An integer argument exceeds 53 bits. Store it as `TEXT`. |
| `SQL_MANY_STATEMENTS`, `SQL_NO_STATEMENT` | `execute()` and batch steps need exactly one statement. |
| `SQL_PARSE_ERROR` | The SQL contains a NUL character or malformed transaction control. |
| `ROLLBACK_CONFLICT_NOT_SUPPORTED` | The SQL uses `ROLLBACK` as a conflict resolution. |
| `FLOAT_NOT_FINITE` | The result contains an infinite number. |
| `RESPONSE_TOO_LARGE` | The result exceeds 16 MiB. Paginate. |
| `REQUEST_TOO_LARGE` | The request exceeds 15 MiB. Split it. |
| `SQLITE_READONLY` | The API key is read-only. |
| `SQLITE_LOCKED` | An open cursor blocks a schema change. Finish or close it, then retry. |
| `RATE_LIMITED` | Too many requests (HTTP status 429). Retry with exponential backoff. |
| `AUTH_JWT_INVALID` | The API key is missing, malformed or wrong. Do not retry. |
| `AUTH_JWT_EXPIRED`, `AUTH_TOKEN_INACTIVE` | The API key has expired or was revoked. Do not retry. |
| `INTERNAL_ERROR` | The server failed unexpectedly. |

If a WebSocket connection is refused, the client reports `HRANA_WEBSOCKET_ERROR` instead, with the HTTP
status in the message: `401` for an invalid key, `429` for the rate limit.

## Use without the client library

Prefer an official client. If none exists for your language, send JSON to `POST /v3/pipeline`:

```http
POST /v3/pipeline HTTP/1.1
Host: db.domain.com
Authorization: Bearer <API key>
Content-Type: application/json

{
  "baton": null,
  "requests": [
    {
      "type": "execute",
      "stmt": {
        "sql": "SELECT id, name FROM users WHERE id = ?",
        "args": [{ "type": "integer", "value": "1" }]
      }
    },
    { "type": "close" }
  ]
}
```

```json
{
  "baton": null,
  "base_url": null,
  "results": [
    {
      "type": "ok",
      "response": {
        "type": "execute",
        "result": {
          "cols": [{ "name": "id", "decltype": null }, { "name": "name", "decltype": null }],
          "rows": [[{ "type": "integer", "value": "1" }, { "type": "text", "value": "Ada" }]],
          "affected_row_count": 0,
          "last_insert_rowid": null
        }
      }
    },
    { "type": "ok", "response": { "type": "close" } }
  ]
}
```

- Values are `{"type": "null"}`, `{"type": "integer", "value": "1"}` (a string),
  `{"type": "float", "value": 1.5}`, `{"type": "text", "value": "a"}` and
  `{"type": "blob", "base64": "AQI="}`.
- Named arguments are `"named_args": [{ "name": "id", "value": { ... } }]`.
- **Check every entry of `results`.** A failed statement has the form
  `{"type": "error", "error": {"message", "code"}}` while the HTTP status is still `200`, and later
  requests of the pipeline still run. A pipeline is not a transaction. For atomic work, use a request
  of type `batch` or `sequence` that contains `BEGIN` and `COMMIT`.
- If the whole request fails, the status is `4xx` or `5xx` and the body is `{"message", "code"}`.
- `POST /v3/cursor` streams the results of a batch. Outside of a transaction, their size is unlimited.
- `describe` requests are not supported.

The server also accepts Hrana 2 at `/v2/pipeline` and Protobuf at `/v3-protobuf/pipeline` and
`/v3-protobuf/cursor`. WebSocket clients must offer the subprotocol `hrana2`, `hrana3` or
`hrana3-protobuf`, and send `hello` as their first message.
