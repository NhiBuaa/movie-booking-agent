CREATE TABLE IF NOT EXISTS account_discovery_controls (
  account_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('ON', 'OFF')) DEFAULT 'OFF',
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'OFF', 'RESET', 'PENDING_CLOSURE', 'UNCONFIRMED')) DEFAULT 'OFF',
  state_revision BIGINT NOT NULL DEFAULT 1,
  reset_epoch BIGINT NOT NULL DEFAULT 1,
  fence_epoch BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS account_taste_profiles (
  account_id TEXT PRIMARY KEY,
  reset_epoch BIGINT NOT NULL DEFAULT 1,
  genre_scores JSONB NOT NULL DEFAULT '{}'::jsonb,
  cinema_scores JSONB NOT NULL DEFAULT '{}'::jsonb,
  format_scores JSONB NOT NULL DEFAULT '{}'::jsonb,
  signal_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS discovery_signals (
  signal_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  signal_epoch BIGINT NOT NULL DEFAULT 1,
  signal_type TEXT NOT NULL,
  movie_id TEXT,
  cinema_id TEXT,
  genre TEXT,
  format TEXT,
  minimized_topic TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (account_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_discovery_signals_expires
  ON discovery_signals (expires_at);

CREATE TABLE IF NOT EXISTS personalization_cleanups (
  cleanup_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  fence_epoch BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'COMPLETED', 'UNCONFIRMED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
