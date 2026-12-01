CREATE TABLE IF NOT EXISTS search_index_generations (
  generation BIGINT PRIMARY KEY,
  collection_name TEXT NOT NULL UNIQUE,
  model_name TEXT NOT NULL,
  preprocess_version TEXT NOT NULL,
  vector_space TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('BUILDING', 'ACTIVE', 'RETAINED', 'ROLLED_BACK')),
  activated_at TIMESTAMPTZ,
  retain_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS search_index_obligations (
  obligation_id TEXT PRIMARY KEY,
  movie_id TEXT NOT NULL,
  target_generation BIGINT NOT NULL,
  catalog_version BIGINT NOT NULL,
  content_hash TEXT NOT NULL,
  model_name TEXT NOT NULL,
  preprocess_version TEXT NOT NULL,
  vector_space TEXT NOT NULL,
  is_tombstone BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ENQUEUED', 'PROCESSING', 'COMPLETED', 'DLQ')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (movie_id, target_generation)
);

CREATE INDEX IF NOT EXISTS idx_search_obligations_pending
  ON search_index_obligations (status, updated_at)
  WHERE status <> 'COMPLETED';

CREATE TABLE IF NOT EXISTS search_vector_coverage (
  generation BIGINT NOT NULL,
  movie_id TEXT NOT NULL,
  catalog_version BIGINT NOT NULL,
  content_hash TEXT NOT NULL,
  model_name TEXT NOT NULL,
  preprocess_version TEXT NOT NULL,
  vector_space TEXT NOT NULL,
  is_covered BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (generation, movie_id)
);
