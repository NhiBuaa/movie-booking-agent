CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS movies (
  movie_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  original_title TEXT,
  synopsis TEXT NOT NULL DEFAULT '',
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  age_rating TEXT NOT NULL,
  release_status TEXT NOT NULL CHECK (release_status IN ('NOW_SHOWING', 'COMING_SOON', 'ENDED', 'UNPUBLISHED')),
  release_date DATE,
  director TEXT,
  cast_names TEXT[] NOT NULL DEFAULT '{}',
  language TEXT,
  subtitles TEXT,
  poster_url TEXT,
  backdrop_url TEXT,
  catalog_version BIGINT NOT NULL DEFAULT 1,
  content_hash TEXT NOT NULL,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS movie_aliases (
  alias_id TEXT PRIMARY KEY,
  movie_id TEXT NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
  alias_text TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'vi'
);

CREATE INDEX IF NOT EXISTS idx_movie_aliases_normalized
  ON movie_aliases (normalized_alias);

CREATE TABLE IF NOT EXISTS genres (
  genre_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS movie_genres (
  movie_id TEXT NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
  genre_id TEXT NOT NULL REFERENCES genres(genre_id) ON DELETE CASCADE,
  PRIMARY KEY (movie_id, genre_id)
);

CREATE TABLE IF NOT EXISTS movie_versions (
  version_id TEXT PRIMARY KEY,
  movie_id TEXT NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  audio_language TEXT,
  subtitle_language TEXT
);

CREATE TABLE IF NOT EXISTS movie_media (
  media_id TEXT PRIMARY KEY,
  movie_id TEXT NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
  media_type TEXT NOT NULL CHECK (media_type IN ('TRAILER', 'TEASER', 'POSTER', 'STILL', 'BACKDROP')),
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  thumbnail_url TEXT,
  duration_seconds INTEGER,
  aspect_ratio TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_approved BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS movie_release_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  movie_id TEXT NOT NULL REFERENCES movies(movie_id) ON DELETE CASCADE,
  catalog_version BIGINT NOT NULL,
  release_status TEXT NOT NULL,
  snapshot_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outbox_events (
  event_id TEXT PRIMARY KEY,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF current_setting('wal_level', true) = 'logical'
     AND NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'd01_catalog_outbox_pub') THEN
    CREATE PUBLICATION d01_catalog_outbox_pub FOR TABLE outbox_events;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  NULL;
END $$;
