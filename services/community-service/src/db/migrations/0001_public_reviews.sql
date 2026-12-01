CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reviews (
  review_id TEXT PRIMARY KEY,
  movie_id TEXT NOT NULL,
  author_display_name TEXT NOT NULL,
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  title TEXT,
  body TEXT NOT NULL,
  has_spoiler BOOLEAN NOT NULL DEFAULT FALSE,
  spoiler_label TEXT,
  is_verified_ticket BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (status IN ('PUBLISHED', 'HIDDEN', 'REMOVED', 'PENDING')),
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_reviews_movie_published
  ON reviews (movie_id, published_at DESC)
  WHERE status = 'PUBLISHED' AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS review_versions (
  version_id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(review_id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL DEFAULT 1,
  body_snapshot TEXT NOT NULL,
  rating_snapshot SMALLINT NOT NULL CHECK (rating_snapshot BETWEEN 1 AND 5),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS moderation_actions (
  action_id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(review_id) ON DELETE CASCADE,
  action_type TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  acted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS review_appeals (
  appeal_id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(review_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'UPHELD', 'REJECTED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS movie_rating_summaries (
  movie_id TEXT PRIMARY KEY,
  average_score NUMERIC(3, 1),
  total_reviews INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
