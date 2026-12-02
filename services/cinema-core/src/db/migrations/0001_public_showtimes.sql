CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cinemas (
  cinema_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  brand TEXT,
  city TEXT NOT NULL,
  district TEXT,
  address TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  image_url TEXT,
  gallery_urls TEXT[] NOT NULL DEFAULT '{}',
  amenities TEXT[] NOT NULL DEFAULT '{}',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auditoriums (
  auditorium_id TEXT PRIMARY KEY,
  cinema_id TEXT NOT NULL REFERENCES cinemas(cinema_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  format TEXT NOT NULL,
  total_seats INTEGER NOT NULL DEFAULT 64 CHECK (total_seats > 0),
  UNIQUE (cinema_id, auditorium_id)
);

CREATE TABLE IF NOT EXISTS showtimes (
  showtime_id TEXT PRIMARY KEY,
  movie_id TEXT NOT NULL,
  movie_version_id TEXT,
  cinema_id TEXT NOT NULL REFERENCES cinemas(cinema_id) ON DELETE CASCADE,
  auditorium_id TEXT NOT NULL REFERENCES auditoriums(auditorium_id) ON DELETE CASCADE,
  start_time TIMESTAMPTZ NOT NULL,
  format TEXT NOT NULL,
  base_price_vnd INTEGER CHECK (base_price_vnd IS NULL OR base_price_vnd >= 0),
  currency TEXT NOT NULL DEFAULT 'VND',
  price_confirmed BOOLEAN NOT NULL DEFAULT TRUE,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  available_seats_count INTEGER DEFAULT 64 CHECK (available_seats_count IS NULL OR available_seats_count >= 0),
  sales_state TEXT NOT NULL CHECK (sales_state IN ('OPEN', 'CLOSED', 'CANCELLED')),
  booking_cutoff_minutes INTEGER NOT NULL DEFAULT 5 CHECK (booking_cutoff_minutes >= 0),
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE auditoriums DROP CONSTRAINT IF EXISTS uq_auditoriums_cinema_auditorium;
ALTER TABLE auditoriums ADD CONSTRAINT uq_auditoriums_cinema_auditorium UNIQUE (cinema_id, auditorium_id);

ALTER TABLE showtimes ADD COLUMN IF NOT EXISTS movie_version_id TEXT;
ALTER TABLE showtimes ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'VND';
ALTER TABLE showtimes ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE showtimes ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;
ALTER TABLE showtimes ADD COLUMN IF NOT EXISTS checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE showtimes ALTER COLUMN available_seats_count DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_showtimes_cinema_auditorium'
  ) THEN
    ALTER TABLE showtimes
      ADD CONSTRAINT fk_showtimes_cinema_auditorium
      FOREIGN KEY (cinema_id, auditorium_id)
      REFERENCES auditoriums(cinema_id, auditorium_id)
      ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_showtimes_movie_start
  ON showtimes (movie_id, start_time);

CREATE INDEX IF NOT EXISTS idx_showtimes_cinema_start
  ON showtimes (cinema_id, start_time);
