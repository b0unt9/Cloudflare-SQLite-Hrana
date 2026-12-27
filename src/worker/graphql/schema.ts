import {
  buildSchema,
  type ConstValueNode,
  GraphQLError,
  type GraphQLScalarType,
  type GraphQLSchema,
  Kind,
} from "graphql";

/** Schema of the management API in the GraphQL schema definition language. */
export const typeDefs = /* GraphQL */ `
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
`;

function toSafeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new GraphQLError("SafeInt must be an integer of up to 53 bits");
  }
  return value;
}

/**
 * Builds the executable schema.
 *
 * @returns A schema whose resolvers are the methods of the root value.
 */
export function createSchema(): GraphQLSchema {
  const schema = buildSchema(typeDefs);
  // buildSchema() can only declare custom scalars, which would accept any value.
  Object.assign(schema.getType("SafeInt") as GraphQLScalarType, {
    coerceOutputValue: toSafeInt,
    coerceInputValue: toSafeInt,
    coerceInputLiteral: (node: ConstValueNode) =>
      toSafeInt(node.kind === Kind.INT ? Number(node.value) : undefined),
  } satisfies Partial<GraphQLScalarType>);
  return schema;
}
