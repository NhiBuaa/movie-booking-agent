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
  total_seats INTEGER NOT NULL DEFAULT 64 CHECK (total_seats > 0)
);

CREATE TABLE IF NOT EXISTS showtimes (
  showtime_id TEXT PRIMARY KEY,
  movie_id TEXT NOT NULL,
  cinema_id TEXT NOT NULL REFERENCES cinemas(cinema_id) ON DELETE CASCADE,
  auditorium_id TEXT NOT NULL REFERENCES auditoriums(auditorium_id) ON DELETE CASCADE,
  start_time TIMESTAMPTZ NOT NULL,
  format TEXT NOT NULL,
  base_price_vnd INTEGER CHECK (base_price_vnd IS NULL OR base_price_vnd >= 0),
  price_confirmed BOOLEAN NOT NULL DEFAULT TRUE,
  available_seats_count INTEGER NOT NULL DEFAULT 64 CHECK (available_seats_count >= 0),
  sales_state TEXT NOT NULL CHECK (sales_state IN ('OPEN', 'CLOSED', 'CANCELLED')),
  booking_cutoff_minutes INTEGER NOT NULL DEFAULT 5 CHECK (booking_cutoff_minutes >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_showtimes_movie_start
  ON showtimes (movie_id, start_time);

CREATE INDEX IF NOT EXISTS idx_showtimes_cinema_start
  ON showtimes (cinema_id, start_time);
