# Protocol compatibility

This server implements [Hrana 2](https://github.com/tursodatabase/libsql/blob/main/docs/HRANA_2_SPEC.md) and [Hrana 3](https://github.com/tursodatabase/libsql/blob/main/docs/HRANA_3_SPEC.md) on top of SQLite in Durable Objects. It differs from other libSQL servers in the ways described below.

## Endpoints

| Request | Purpose |
|---|---|
| `GET /v2`, `GET /v3`, `GET /v3-protobuf` | Protocol version checks, which need no API key |
| `POST /v2/pipeline`, `POST /v3/pipeline`, `POST /v3-protobuf/pipeline` | Execute requests |
| `POST /v3/cursor`, `POST /v3-protobuf/cursor` | Execute a batch and stream its results |
| `GET /<API key>` | Open a WebSocket connection |

The API key determines the database. HTTP requests carry it in the `Authorization: Bearer` header, and WebSocket connections in their URL, such as `wss://db.domain.com/<API key>`. WebSocket clients must offer one of the subprotocols `hrana2`, `hrana3` and `hrana3-protobuf`.

### Authentication over WebSocket

The server verifies the key in the URL before it accepts the connection. An invalid key fails the handshake with status `401`.

As the protocol requires, the first message must still be `hello`. Its `jwt` may be missing, `null`, or the same key as in the URL, so it makes no difference whether `authToken` is passed to `createClient()` in addition to the URL. If the message contains another key for the same database, the connection uses that key's permissions and expiry from then on.

A client can send `hello` again at any time to replace its key, for example before the old one expires. Without a `jwt`, a repeated `hello` leaves the key unchanged. If the server rejects a key, it closes the connection.

## Features

| Feature | Hrana 2 (JSON) | Hrana 3 (JSON) | Hrana 3 (Protobuf) |
|---|:-:|:-:|:-:|
| HTTP pipelines | Yes | Yes | Yes |
| WebSocket | Yes | Yes | Yes |
| `execute`, `batch`, `sequence` | Yes | Yes | Yes |
| `store_sql`, `close_sql` | Yes | Yes | Yes |
| Conditional batch steps | Yes | Yes | Yes |
| Cursors | - | Yes | Yes |
| `get_autocommit`, `is_autocommit` | - | Yes | Yes |
| Repeated `hello` to authenticate again | Yes | Yes | Yes |
| Infinite numbers in results | No | No | Yes |
| Transactions within one request | Yes | Yes | Yes |
| Transactions across requests | No | No | No |
| `describe` | No | No | No |

`-` means that this protocol version does not define the feature.

A column's declared type (`decltype`) is always `null`, because Durable Object SQLite does not expose it.

### Official clients

`@libsql/client` uses Hrana 2 and works over HTTP and WebSocket, except for `client.transaction()`.

`@libsql/hrana-client` can also use Hrana 3. Version 0.10.0 decodes the last inserted row ID of Protobuf cursors incorrectly: it reads the field as `uint64`, although the specification defines it as `sint64`, and so reports 10 instead of 5. Other results are not affected.

## Transactions

Durable Object SQLite does not execute `BEGIN` or `SAVEPOINT`. The server emulates them within a single `batch` or `sequence` request:

- `BEGIN`, `COMMIT`, `END` and `ROLLBACK` behave as in SQLite. After an error, a batch continues with the next step whose condition is met, so a client can roll back explicitly.
- `SAVEPOINT`, `RELEASE` and `ROLLBACK TO` can be nested up to 100 levels. A savepoint outside a transaction starts one.
- If a statement of a `sequence` fails inside a transaction, the transaction is rolled back.
- If a transaction is still open at the end of the request, it is rolled back, and the request fails with `INTERACTIVE_TX_NOT_SUPPORTED`. No results from inside the transaction are returned.

Since no transaction survives a request, `get_autocommit` always returns `true`.

### Conflict handling

`ROLLBACK` as a conflict resolution is rejected with `ROLLBACK_CONFLICT_NOT_SUPPORTED`. This concerns `INSERT OR ROLLBACK`, `UPDATE OR ROLLBACK`, `ON CONFLICT ROLLBACK` in table definitions, and `RAISE(ROLLBACK, ...)` in triggers. Executing them would make Cloudflare reset the Durable Object and disconnect all of its clients. `ABORT`, `FAIL`, `IGNORE` and `REPLACE` are supported.

### Foreign keys

Foreign keys are enforced by default. `PRAGMA foreign_keys = OFF` takes effect only until the end of the request that contains it, like all [connection settings](#connection-settings). It has no effect after a write in the same request.

If a database uses deferred foreign keys, the server runs `PRAGMA foreign_key_check` before each commit. The check reads all rows of tables with foreign keys, which counts towards your billed row reads. Other databases are not affected.

A transaction with deferred foreign keys can commit if it leaves no more violations behind than it found. This is slightly more permissive than SQLite. For example, a transaction may replace a parent table with a copy, although SQLite would count its child rows as violations. If a foreign key refers to columns without a unique index, the violations of its table cannot be checked.

### Connection settings

All clients of a database share one SQLite connection. So that they do not affect each other, the server resets these settings to their defaults after the request that changes them: `case_sensitive_like`, `defer_foreign_keys`, `foreign_keys`, `ignore_check_constraints`, `legacy_alter_table`, `recursive_triggers` and `reverse_unordered_selects`. For a cursor, this happens whenever the client has fetched a part of the results. Put the `PRAGMA` into the same `batch` or `sequence` as the statements that depend on it.

## Statements and arguments

- An `execute` request or batch step must contain exactly one statement. Use `sequence`, or `client.executeMultiple()`, for scripts.
- Named arguments fill parameters such as `:name`, `@name` and `$name`. The prefix may be omitted.
- Positional arguments fill only `?` and `?NNN` parameters. They cannot be used for named parameters.
- Every parameter needs an argument, and every argument must be used. Otherwise the statement fails with `ARGS_INVALID`. As in SQLite, `?2` on its own expects two positional arguments.

## Values

- **Integers** outside the range -(2^53 - 1) to 2^53 - 1 are rejected as arguments with `INTEGER_OVERFLOW`. In results, larger integers are returned as rounded floating-point numbers. The last inserted row ID is always exact.
- **Whole floating-point numbers** such as `5.0` are returned as integers, because Durable Object SQLite does not distinguish them in results.
- **Infinite numbers** cannot be represented in JSON. A statement that returns one fails with `FLOAT_NOT_FINITE` and has no effect. The Protobuf encoding supports them.
- **Blobs** in JSON must be valid Base64, with or without padding. Other data is rejected with `PROTOCOL_ERROR`.
- **Text** may contain any Unicode characters. SQL text must not contain NUL characters.

## Read-only API keys

SQLite in Durable Objects has no read-only mode, so the server checks every statement of a read-only key. It permits:

- `SELECT` and `VALUES`
- `WITH ... SELECT`
- `EXPLAIN` of a permitted statement
- `BEGIN`, `COMMIT`, `ROLLBACK` and savepoints
- Pragmas that inspect the database, such as `PRAGMA table_info(users)`, without assignments

Anything else fails with `SQLITE_READONLY`. This includes unusual but harmless statements, such as `WITH ... VALUES`, because the check only permits what is known to be safe.

Durable Object SQLite itself rejects some of the permitted pragmas, such as `PRAGMA page_count`.

## Limits

| Limit | Value |
|---|---|
| Request body or WebSocket message size | 15 MiB |
| First WebSocket message (`hello`) size | 16 KiB |
| Size of all results in a pipeline or WebSocket response | About 16 MiB |
| Size of all results in one transaction, also with cursors | About 16 MiB |
| Query results outside a transaction, with cursors | Unlimited |
| Statement length | 100 KB |
| Distinct parameters per statement | 100 |
| Stored SQL text over WebSocket | 2 MB each, 16 MiB per connection |
| Stored SQL text over HTTP | 16 MiB for all streams of a database |
| Idle HTTP stream lifetime | 60 seconds |
| Idle cursor lifetime | 30 seconds |

HTTP requests and WebSocket handshakes also have [rate limits](security-and-waf.md#rate-limits), which you can configure. Requests over an open WebSocket connection are not limited.

Column names and error messages count towards the size of results. If not even the errors fit into the response, the request fails as a whole with `RESPONSE_TOO_LARGE`.

An API key is checked again whenever a client reads more of a cursor. If the key was revoked or has expired, the cursor ends with an error, and its remaining steps do not run.

A cursor that is being read locks its tables. Until it is finished or closed, statements such as `DROP TABLE` and `ALTER TABLE` fail with `SQLITE_LOCKED`.

HTTP stream and cursor state is kept in memory. It is lost if Cloudflare moves or restarts the Durable Object, and clients then have to start again. WebSocket connections and their stored SQL survive hibernation.

## Error codes

Errors have the form `{ "message": "...", "code": "..." }`. They are part of the result if a single statement or request fails. If a whole HTTP request fails, the response has the status below, and its body is JSON even for Protobuf clients.

| Code | HTTP status | Meaning |
|---|---|---|
| `AUTH_JWT_INVALID` | 401 | The API key is missing, malformed, wrongly signed, or for another database. |
| `AUTH_JWT_EXPIRED` | 401 | The API key has expired. |
| `AUTH_TOKEN_INACTIVE` | 401 | The API key was revoked, its grace period has ended, or its database was deleted. |
| `AUTH_MISCONFIGURED` | 500 | `JWT_SECRET` is shorter than 32 bytes, or Cloudflare Access is not configured. |
| `ACCESS_DENIED` | 403 | Cloudflare Access did not authenticate a request to the management API. |
| `ARGS_INVALID` | - | The arguments do not match the statement parameters. |
| `INTEGER_OVERFLOW` | - | An integer argument exceeds 53 bits. |
| `SQL_PARSE_ERROR` | - | The SQL text contains a NUL character or malformed transaction control. |
| `ROLLBACK_CONFLICT_NOT_SUPPORTED` | - | The statement uses `ROLLBACK` as its [conflict resolution](#conflict-handling). |
| `NOT_FOUND` | 404 | The path, database or API key does not exist. |
| `METHOD_NOT_ALLOWED` | 405 | The path does not support the HTTP method. |
| `UPGRADE_REQUIRED` | 426 | The path only accepts WebSocket connections. |
| `RATE_LIMITED` | 429 | The client or the database has exceeded a [rate limit](security-and-waf.md#rate-limits). |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | The management API requires `Content-Type: application/json`. |
| `REQUEST_TOO_LARGE` | 413 | The request body is too large. |
| `INVALID_INPUT` | - | An argument of a management operation is invalid. |
| `CONFLICT` | - | A management operation conflicts with the current state, such as a name that is in use. |
| `PITR_FAILED` | - | Point-in-time recovery failed or is not available. |
| `PROTOCOL_ERROR` | 400 | The request or message violates the Hrana protocol. |
| `BATON_INVALID` | 400 | The HTTP stream does not exist or has expired. |
| `STREAM_CLOSED` | - | The request follows the `close` request of its stream. |
| `CURSOR_NOT_FOUND` | - | The cursor does not exist or was closed after being idle. |
| `STORED_SQL_NOT_FOUND` | - | No SQL text is stored under the `sql_id`. |
| `STORED_SQL_TOO_LARGE` | - | The SQL text, or all stored SQL texts together, exceed the [limits](#limits). |
| `SQL_NO_STATEMENT` | - | The SQL text contains no statement. |
| `SQL_MANY_STATEMENTS` | - | The SQL text contains more than one statement. |
| `INTERACTIVE_TX_NOT_SUPPORTED` | - | A transaction was still open at the end of the request. |
| `DESCRIBE_NOT_SUPPORTED` | - | The server does not implement `describe`. |
| `RESPONSE_TOO_LARGE` | 500 | The result exceeds the limit for buffered responses. Use a cursor. |
| `FLOAT_NOT_FINITE` | - | The result contains an infinite number, which JSON cannot represent. |
| `INTERNAL_ERROR` | 500 | The server failed unexpectedly. The Worker logs contain the details. |

SQLite errors use the name of their [extended result code](https://www.sqlite.org/rescode.html), such as `SQLITE_ERROR`, `SQLITE_CONSTRAINT_UNIQUE` or `SQLITE_LOCKED`. `SQLITE_READONLY` means that the API key is read-only.
