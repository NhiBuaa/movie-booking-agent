-- External recovery-fence authority store.
-- Stored in a dedicated PostgreSQL instance & volume outside cinema_core backups
-- so post-restore reconciliation detects stale or missing backup restoration evidence.

SELECT 'CREATE ROLE fence_owner WITH LOGIN PASSWORD ''fence_dev_local_pass'''
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fence_owner')\gexec

SELECT 'CREATE DATABASE discovery_fence_dev OWNER fence_owner'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'discovery_fence_dev')\gexec

\connect discovery_fence_dev
REVOKE ALL ON DATABASE discovery_fence_dev FROM PUBLIC;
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
