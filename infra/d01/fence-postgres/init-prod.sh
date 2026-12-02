#!/bin/sh
(
set -eu

FENCE_DB="${FENCE_DB_NAME:-discovery_fence}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v fence_pass="$FENCE_DB_PASSWORD" \
  -v fence_db="$FENCE_DB" <<'EOSQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fence_owner') THEN
    EXECUTE format('CREATE ROLE fence_owner WITH LOGIN PASSWORD %L', :'fence_pass');
  END IF;
END
$$;

SELECT format('CREATE DATABASE %I OWNER fence_owner', :'fence_db')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'fence_db')\gexec
EOSQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$FENCE_DB" <<'EOSQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO fence_owner;

CREATE TABLE IF NOT EXISTS account_deletion_fences (
  account_id TEXT PRIMARY KEY,
  deletion_requested_at TIMESTAMPTZ NOT NULL,
  effective_after TIMESTAMPTZ NOT NULL,
  fence_epoch BIGINT NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('PENDING_CLOSURE', 'DELETED', 'CANCELLED')),
  evidence_digest TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE account_deletion_fences OWNER TO fence_owner;

CREATE TABLE IF NOT EXISTS account_reset_fences (
  account_id TEXT PRIMARY KEY,
  reset_epoch BIGINT NOT NULL DEFAULT 1,
  cleanup_id TEXT NOT NULL,
  reset_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE account_reset_fences OWNER TO fence_owner;
EOSQL
)
