-- Metadata for logical databases and their API tokens.
-- Every timestamp is in epoch seconds, matching the `iat` and `exp` JWT claims.

CREATE TABLE databases (
  uuid TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE,
  location_hint TEXT,
  -- Cached storage size, so that listing databases does not wake their Durable Objects.
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  last_undo_bookmark TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE api_tokens (
  jti TEXT PRIMARY KEY NOT NULL,
  database_uuid TEXT NOT NULL REFERENCES databases (uuid) ON DELETE CASCADE,
  name TEXT NOT NULL,
  rw INTEGER NOT NULL CHECK (rw IN (0, 1)),
  -- NULL means that the token never expires.
  expires_at INTEGER,
  revoked_at INTEGER,
  -- Set once the token has been rotated.
  replaced_by_jti TEXT REFERENCES api_tokens (jti) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_api_tokens_database ON api_tokens (database_uuid, created_at);
CREATE INDEX idx_api_tokens_created_at ON api_tokens (created_at);
-- Keeps the ON DELETE SET NULL action from scanning the whole table.
CREATE INDEX idx_api_tokens_replaced_by ON api_tokens (replaced_by_jti);
