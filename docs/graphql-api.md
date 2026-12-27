# GraphQL API

The dashboard uses a GraphQL API that you can also call from scripts. It has a single endpoint:

```http
POST /dashboard/graphql
Content-Type: application/json

{ "query": "...", "variables": { } }
```

## Authentication

Requests must pass the Cloudflare Access application that protects `/dashboard`. The Worker verifies the token that Access adds to each request, and rejects everything if Access is not configured.

For scripts, create a [service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) and add a **Service Auth** policy to the Access application. Then send the token with every request:

```sh
curl https://db.domain.com/dashboard/graphql \
  --header "CF-Access-Client-Id: $CLIENT_ID" \
  --header "CF-Access-Client-Secret: $CLIENT_SECRET" \
  --header "Content-Type: application/json" \
  --data '{ "query": "{ summary { databaseCount } }" }'
```

During local development, `ACCESS_DEV_BYPASS=true` in `.dev.vars` makes this unnecessary.

## Conventions

- Times are in seconds since the Unix epoch, and sizes are in bytes.
- Lists accept `limit`, which is 1 to 100, and `offset`. `totalCount` counts the matches on all pages.
- The response status is `200` even if an operation fails. Check `errors`, whose `extensions.code` is one of the documented [error codes](protocol-compatibility.md#error-codes).
- An operation runs to completion even if the client disconnects.
- A `warning` in the result means that the operation succeeded, but a step after it failed. It explains what to do.

## Databases

List databases and fleet totals:

```graphql
query Overview($search: String) {
  summary { databaseCount totalSizeBytes usableApiTokenCount }
  databases(search: $search, limit: 20) {
    totalCount
    items { uuid name locationHint sizeBytes usableApiTokenCount createdAt }
  }
}
```

```json
{ "search": "orders" }
```

Reading a database's current size wakes its Durable Object. The list therefore returns cached sizes if there are more than 20 databases, unless you set `refreshSizes: true`. Queries that do not select `sizeBytes` never wake a database. A single database always has its current size:

```graphql
query Database($uuid: ID!) {
  database(uuid: $uuid) { name sizeBytes lastUndoBookmark }
}
```

```json
{ "uuid": "3f0c6e0a-7c1e-4a55-9d0f-2f4b8e6d1c3a" }
```

Create a database. The location is a hint for Cloudflare and cannot be changed later:

```graphql
mutation CreateDatabase($input: CreateDatabaseInput!) {
  createDatabase(input: $input) { uuid name locationHint }
}
```

```json
{ "input": { "name": "orders", "locationHint": "WEUR" } }
```

Clear a database but keep its API keys, or delete it entirely. Both disconnect all clients:

```graphql
mutation ResetDatabase($uuid: ID!) {
  resetDatabase(uuid: $uuid) { uuid sizeBytes }
}
```

```graphql
mutation DeleteDatabase($uuid: ID!) {
  deleteDatabase(uuid: $uuid) { uuid warning }
}
```

## API keys

An API key, called `ApiToken` in the schema, is a signed JWT that grants access to one database. The server stores only its metadata, so the `jwt` field is your only chance to save it.

Create a key. It never expires if you omit `expiresInSeconds`:

```graphql
mutation CreateApiToken($input: CreateApiTokenInput!) {
  createApiToken(input: $input) {
    jwt
    apiToken { jti name rw expiresAt }
  }
}
```

```json
{
  "input": {
    "databaseUuid": "3f0c6e0a-7c1e-4a55-9d0f-2f4b8e6d1c3a",
    "name": "production-server",
    "rw": true,
    "expiresInSeconds": 7776000
  }
}
```

Find keys across all databases. Every part of the filter is optional:

```graphql
query ApiTokens($filter: ApiTokenFilter) {
  apiTokens(filter: $filter, limit: 50, offset: 0) {
    totalCount
    items {
      jti
      name
      databaseUuid
      databaseName
      rw
      status
      expiresAt
      revokedAt
      replacedByJti
      replacesJti
    }
  }
}
```

```json
{ "filter": { "search": "server", "rw": true, "status": "ACTIVE" } }
```

### Rotation

Rotating a key creates a new one with the same name, permission and lifetime:

```graphql
mutation RotateApiToken($jti: ID!, $gracePeriodSeconds: Int!) {
  rotateApiToken(jti: $jti, gracePeriodSeconds: $gracePeriodSeconds) {
    jwt
    warning
    apiToken { jti replacesJti expiresAt }
  }
}
```

```json
{ "jti": "9b2d7c54-0f6f-4a0e-8f61-5d1f0a3c7e42", "gracePeriodSeconds": 86400 }
```

| `gracePeriodSeconds` | Effect on the old key |
|---|---|
| `0` | It stops working at once, and its WebSocket connections are closed. |
| `300`, `3600`, `86400`, `604800` | It keeps working for 5 minutes, 1 hour, 24 hours or 7 days, but never beyond its own expiry. |

To rotate a key without downtime:

1. Rotate it with a grace period that is long enough to update all applications.
2. Replace the key in your applications.
3. Wait for the grace period to end, or revoke the old key once nothing uses it anymore.

Only an `ACTIVE` key can be rotated. If open connections could not be notified, the result still contains the new key together with a `warning`. Revoke the old key in that case.

### Revocation

Revoking a key ends its use immediately and closes its connections. If the result contains a `warning`, revoke the key again to retry:

```graphql
mutation RevokeApiToken($jti: ID!) {
  revokeApiToken(jti: $jti) {
    warning
    apiToken { status revokedAt }
  }
}
```

## Point-in-time recovery

A database can return to any state from the last 30 days. Specify either a `timestamp` or a `bookmark`:

```graphql
mutation RestoreDatabase($input: RestoreDatabaseInput!) {
  restoreDatabasePitr(input: $input) {
    undoBookmark
    warning
    database { lastUndoBookmark }
  }
}
```

```json
{
  "input": {
    "databaseUuid": "3f0c6e0a-7c1e-4a55-9d0f-2f4b8e6d1c3a",
    "timestamp": 1798300800
  }
}
```

A restore takes two steps:

1. The server schedules the restore, which returns a bookmark for the current state, and stores it as `lastUndoBookmark`.
2. It disconnects all clients and restarts the Durable Object, which then loads the earlier state. Clients can reconnect right away.

The database restarts even if the bookmark could not be stored. In that case, the result contains a `warning`, and you should save the returned `undoBookmark` yourself.

Undo the most recent restore. Changes made after it are lost:

```graphql
mutation UndoRestore($databaseUuid: ID!) {
  undoDatabasePitr(databaseUuid: $databaseUuid) { undoBookmark warning }
}
```

Undoing is a restore as well, so undoing twice brings the restored state back.

## Schema

```graphql
"""
An integer of up to 53 bits, which is sent as a JSON number. Times are in seconds since the Unix
epoch.
"""
scalar SafeInt

"Preferred region of a database. It only has an effect when the database is created."
enum LocationHint {
  "Western North America"
  WNAM
  "Eastern North America"
  ENAM
  "South America"
  SAM
  "Western Europe"
  WEUR
  "Eastern Europe"
  EEUR
  "Asia-Pacific"
  APAC
  "Northeast Asia-Pacific"
  APAC_NE
  "Southeast Asia-Pacific"
  APAC_SE
  "Oceania"
  OC
  "Africa"
  AFR
  "Middle East"
  ME
}

enum ApiTokenStatus {
  "The token can be used."
  ACTIVE
  "The token has been replaced but can be used until its grace period ends."
  ROTATING
  "The token was revoked."
  REVOKED
  "The lifetime or grace period of the token has ended."
  EXPIRED
}

"Totals across all databases."
type FleetSummary {
  databaseCount: Int!
  "Sum of the cached database sizes."
  totalSizeBytes: SafeInt!
  "Number of tokens that can be used, including those in a grace period."
  usableApiTokenCount: Int!
}

type Database {
  uuid: ID!
  name: String!
  locationHint: LocationHint
  "Storage size. This may be a cached value in lists."
  sizeBytes: SafeInt!
  "Number of tokens that can be used, including those in a grace period."
  usableApiTokenCount: Int!
  "Bookmark that undoes the most recent restoration."
  lastUndoBookmark: String
  createdAt: SafeInt!
  updatedAt: SafeInt!
}

type DatabasePage {
  items: [Database!]!
  "Number of databases that match the search on all pages."
  totalCount: Int!
}

"Metadata of an API token. The token itself is only available when it is created."
type ApiToken {
  "Unique ID of the token, equal to the jti claim of its JWT."
  jti: ID!
  name: String!
  databaseUuid: ID!
  databaseName: String!
  "Whether the token may write."
  rw: Boolean!
  status: ApiTokenStatus!
  "Time at which the token expires, or null if it never does."
  expiresAt: SafeInt
  revokedAt: SafeInt
  "ID of the token that replaced this one."
  replacedByJti: ID
  "ID of the token that this one replaced."
  replacesJti: ID
  createdAt: SafeInt!
}

type ApiTokenPage {
  items: [ApiToken!]!
  "Number of tokens that match the filter on all pages."
  totalCount: Int!
}

input ApiTokenFilter {
  "Matches any part of the name or ID."
  search: String
  databaseUuid: ID
  rw: Boolean
  status: ApiTokenStatus
}

type DeleteDatabasePayload {
  uuid: ID!
  "Set if the database was removed but its storage could not be deleted."
  warning: String
}

type ApiTokenSecretPayload {
  apiToken: ApiToken!
  "The signed token. It is not stored and cannot be retrieved again."
  jwt: String!
  "Set if connections that use the replaced token could not be notified."
  warning: String
}

type RevokeApiTokenPayload {
  apiToken: ApiToken!
  "Set if connections that use the token could not be closed. Revoke it again to retry."
  warning: String
}

type RestoreDatabasePayload {
  database: Database!
  "Bookmark that undoes this restoration."
  undoBookmark: String!
  "Set if a step after the restoration was scheduled failed."
  warning: String
}

input CreateDatabaseInput {
  "Unique name of 1 to 64 characters."
  name: String!
  locationHint: LocationHint
}

input CreateApiTokenInput {
  databaseUuid: ID!
  "Descriptive name of 1 to 64 characters."
  name: String!
  "Whether the token may write."
  rw: Boolean!
  "Lifetime of at least 60 seconds. The token never expires if this is omitted."
  expiresInSeconds: SafeInt
}

"Exactly one of timestamp and bookmark must be specified."
input RestoreDatabaseInput {
  databaseUuid: ID!
  "Time within the last 30 days."
  timestamp: SafeInt
  bookmark: String
}

type Query {
  summary: FleetSummary!
  """
  Lists databases by name. Sizes are read from the databases themselves if there are at most 20
  databases or if refreshSizes is set. Otherwise they are cached values.
  """
  databases(
    search: String
    limit: Int! = 50
    offset: Int! = 0
    refreshSizes: Boolean! = false
  ): DatabasePage!
  "Returns a database with its current size."
  database(uuid: ID!): Database
  "Lists the tokens of all databases, starting with the newest."
  apiTokens(filter: ApiTokenFilter, limit: Int! = 50, offset: Int! = 0): ApiTokenPage!
}

type Mutation {
  createDatabase(input: CreateDatabaseInput!): Database!
  "Deletes all contents of a database. Its tokens remain valid."
  resetDatabase(uuid: ID!): Database!
  "Deletes a database with its contents and tokens."
  deleteDatabase(uuid: ID!): DeleteDatabasePayload!
  createApiToken(input: CreateApiTokenInput!): ApiTokenSecretPayload!
  """
  Replaces a token with a new one that has the same name, permission and lifetime. The old token
  remains usable during the grace period, which must be 0, 300, 3600, 86400 or 604800 seconds.
  """
  rotateApiToken(jti: ID!, gracePeriodSeconds: Int!): ApiTokenSecretPayload!
  "Ends the use of a token immediately. Revoking a token again notifies its connections again."
  revokeApiToken(jti: ID!): RevokeApiTokenPayload!
  "Restores a database to an earlier state and disconnects its clients."
  restoreDatabasePitr(input: RestoreDatabaseInput!): RestoreDatabasePayload!
  "Undoes the most recent restoration. Undoing twice restores it again."
  undoDatabasePitr(databaseUuid: ID!): RestoreDatabasePayload!
}
```
