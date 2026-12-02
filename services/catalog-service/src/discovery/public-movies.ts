import { createHash, randomUUID } from 'node:crypto';
import type {
  DiscoveryMovieCard,
  DiscoveryMovieDetailDto,
  MovieMediaItem,
} from '@platform/contracts';
import type { Pool } from 'pg';
import { normalizeVietnameseText } from './text-normalize.ts';

interface MovieRow {
  movie_id: string;
  slug: string;
  title: string;
  original_title: string | null;
  synopsis: string;
  duration_minutes: number;
  age_rating: string;
  release_status: 'NOW_SHOWING' | 'COMING_SOON' | 'ENDED' | 'UNPUBLISHED';
  release_date: Date | string | null;
  director: string | null;
  cast_names: string[];
  language: string | null;
  subtitles: string | null;
  poster_url: string | null;
  backdrop_url: string | null;
  catalog_version: string | number;
  content_hash: string;
  is_published: boolean;
}

export interface PublicationUpdateInput {
  isPublished: boolean;
  releaseStatus: 'NOW_SHOWING' | 'COMING_SOON' | 'ENDED' | 'UNPUBLISHED';
  synopsis?: string;
  targetGeneration?: number;
}

export interface CatalogCandidateRecord {
  movieId: string;
  slug: string;
  title: string;
  originalTitle?: string;
  synopsis: string;
  genres: string[];
  formats: string[];
  aliases: string[];
  durationMinutes: number;
  ageRating: string;
  releaseStatus: 'NOW_SHOWING' | 'COMING_SOON' | 'ENDED' | 'UNPUBLISHED';
  releaseDate?: string;
  posterUrl?: string;
  backdropUrl?: string;
  catalogVersion: number;
  contentHash: string;
  isPublished: boolean;
  exactMatchKind?: 'EXACT_TITLE' | 'EXACT_ALIAS' | null;
}

function formatDateOnly(value: Date | string | null): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

export class CatalogPublicMoviesRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async checkReady(): Promise<boolean> {
    const res = await this.pool.query('SELECT 1 FROM movies LIMIT 1');
    return res.rowCount !== null;
  }

  async listPublishedMovies(filters: {
    releaseStatus?: string;
    genre?: string;
    format?: string;
    ids?: string[];
  } = {}): Promise<DiscoveryMovieCard[]> {
    const params: unknown[] = [];
    const conditions: string[] = [
      'm.is_published = TRUE',
      "m.release_status <> 'UNPUBLISHED'",
    ];

    if (filters.releaseStatus) {
      params.push(filters.releaseStatus);
      conditions.push(`m.release_status = $${params.length}`);
    } else {
      conditions.push("m.release_status <> 'ENDED'");
    }
    if (filters.ids && filters.ids.length > 0) {
      params.push(filters.ids);
      conditions.push(`m.movie_id = ANY($${params.length}::text[])`);
    }

    const res = await this.pool.query<
      MovieRow & { genres: string[] | null; formats: string[] | null }
    >(
      `
      SELECT
        m.*,
        COALESCE(array_agg(DISTINCT g.name) FILTER (WHERE g.name IS NOT NULL), '{}') AS genres,
        COALESCE(array_agg(DISTINCT mv.format) FILTER (WHERE mv.format IS NOT NULL), '{}') AS formats
      FROM movies m
      LEFT JOIN movie_genres mg ON mg.movie_id = m.movie_id
      LEFT JOIN genres g ON g.genre_id = mg.genre_id
      LEFT JOIN movie_versions mv ON mv.movie_id = m.movie_id
      WHERE ${conditions.join(' AND ')}
      GROUP BY m.movie_id
      ORDER BY
        CASE m.release_status WHEN 'NOW_SHOWING' THEN 0 ELSE 1 END,
        m.release_date DESC NULLS LAST,
        m.movie_id ASC
      `,
      params,
    );

    let cards: DiscoveryMovieCard[] = res.rows.map((row) => ({
      movieId: row.movie_id,
      slug: row.slug,
      title: row.title,
      ...(row.original_title ? { originalTitle: row.original_title } : {}),
      ...(row.synopsis ? { synopsis: row.synopsis } : {}),
      genres: row.genres ?? [],
      durationMinutes: row.duration_minutes,
      ageRating: row.age_rating,
      releaseStatus: row.release_status,
      ...(formatDateOnly(row.release_date)
        ? { releaseDate: formatDateOnly(row.release_date) }
        : {}),
      ...(row.poster_url ? { posterUrl: row.poster_url } : {}),
      ...(row.backdrop_url ? { backdropUrl: row.backdrop_url } : {}),
      formats: row.formats ?? [],
      catalogVersion: Number(row.catalog_version),
    }));

    if (filters.genre) {
      const targetGenre = normalizeVietnameseText(filters.genre);
      cards = cards.filter((c) =>
        c.genres.some((g) => normalizeVietnameseText(g) === targetGenre),
      );
    }
    if (filters.format) {
      const targetFmt = normalizeVietnameseText(filters.format);
      cards = cards.filter((c) =>
        c.formats.some((f) => normalizeVietnameseText(f) === targetFmt),
      );
    }

    return cards;
  }

  async getPublishedMovieDetail(
    idOrSlug: string,
  ): Promise<DiscoveryMovieDetailDto | null> {
    const res = await this.pool.query<
      MovieRow & { genres: string[] | null; formats: string[] | null }
    >(
      `
      SELECT
        m.*,
        COALESCE(array_agg(DISTINCT g.name) FILTER (WHERE g.name IS NOT NULL), '{}') AS genres,
        COALESCE(array_agg(DISTINCT mv.format) FILTER (WHERE mv.format IS NOT NULL), '{}') AS formats
      FROM movies m
      LEFT JOIN movie_genres mg ON mg.movie_id = m.movie_id
      LEFT JOIN genres g ON g.genre_id = mg.genre_id
      LEFT JOIN movie_versions mv ON mv.movie_id = m.movie_id
      WHERE (m.movie_id = $1 OR m.slug = $1)
        AND m.is_published = TRUE
        AND m.release_status <> 'UNPUBLISHED'
      GROUP BY m.movie_id
      LIMIT 1
      `,
      [idOrSlug],
    );

    const row = res.rows[0];
    if (!row) return null;

    const mediaRes = await this.pool.query<{
      media_id: string;
      movie_id: string;
      media_type: 'TRAILER' | 'TEASER' | 'POSTER' | 'STILL' | 'BACKDROP';
      title: string;
      url: string;
      thumbnail_url: string | null;
      duration_seconds: number | null;
      aspect_ratio: string | null;
      sort_order: number;
    }>(
      `
      SELECT media_id, movie_id, media_type, title, url, thumbnail_url,
             duration_seconds, aspect_ratio, sort_order
      FROM movie_media
      WHERE movie_id = $1 AND is_approved = TRUE
      ORDER BY sort_order ASC, media_id ASC
      `,
      [row.movie_id],
    );

    const media: MovieMediaItem[] = mediaRes.rows.map((m) => ({
      mediaId: m.media_id,
      movieId: m.movie_id,
      mediaType: m.media_type,
      title: m.title,
      url: m.url,
      ...(m.thumbnail_url ? { thumbnailUrl: m.thumbnail_url } : {}),
      ...(m.duration_seconds !== null ? { durationSeconds: m.duration_seconds } : {}),
      ...(m.aspect_ratio ? { aspectRatio: m.aspect_ratio } : {}),
      sortOrder: m.sort_order,
    }));

    const firstTrailer = media.find(
      (m) => m.mediaType === 'TRAILER' || m.mediaType === 'TEASER',
    );

    return {
      movieId: row.movie_id,
      slug: row.slug,
      title: row.title,
      ...(row.original_title ? { originalTitle: row.original_title } : {}),
      ...(row.synopsis ? { synopsis: row.synopsis } : {}),
      genres: row.genres ?? [],
      durationMinutes: row.duration_minutes,
      ageRating: row.age_rating,
      releaseStatus: row.release_status,
      ...(formatDateOnly(row.release_date)
        ? { releaseDate: formatDateOnly(row.release_date) }
        : {}),
      ...(row.poster_url ? { posterUrl: row.poster_url } : {}),
      ...(row.backdrop_url ? { backdropUrl: row.backdrop_url } : {}),
      formats: row.formats ?? [],
      catalogVersion: Number(row.catalog_version),
      ...(row.director ? { director: row.director } : {}),
      ...(row.cast_names?.length ? { cast: row.cast_names } : {}),
      ...(row.language ? { language: row.language } : {}),
      ...(row.subtitles ? { subtitles: row.subtitles } : {}),
      ...(firstTrailer ? { trailerUrl: firstTrailer.url } : {}),
      media,
    };
  }

  async resolveCandidates(input: {
    query?: string;
    movieIds?: string[];
    matchScope?: 'NAME';
  }): Promise<CatalogCandidateRecord[]> {
    const normalizedQuery = input.query ? normalizeVietnameseText(input.query) : '';

    const params: unknown[] = [];
    const conditions: string[] = [
      'm.is_published = TRUE',
      "m.release_status <> 'UNPUBLISHED'",
      "m.release_status <> 'ENDED'",
    ];

    if (input.movieIds && input.movieIds.length > 0) {
      params.push(input.movieIds);
      conditions.push(`m.movie_id = ANY($${params.length}::text[])`);
    }

    const res = await this.pool.query<
      MovieRow & {
        genres: string[] | null;
        formats: string[] | null;
        aliases: string[] | null;
      }
    >(
      `
      SELECT
        m.*,
        COALESCE(array_agg(DISTINCT g.name) FILTER (WHERE g.name IS NOT NULL), '{}') AS genres,
        COALESCE(array_agg(DISTINCT mv.format) FILTER (WHERE mv.format IS NOT NULL), '{}') AS formats,
        COALESCE(array_agg(DISTINCT ma.alias_text) FILTER (WHERE ma.alias_text IS NOT NULL), '{}') AS aliases
      FROM movies m
      LEFT JOIN movie_genres mg ON mg.movie_id = m.movie_id
      LEFT JOIN genres g ON g.genre_id = mg.genre_id
      LEFT JOIN movie_versions mv ON mv.movie_id = m.movie_id
      LEFT JOIN movie_aliases ma ON ma.movie_id = m.movie_id
      WHERE ${conditions.join(' AND ')}
      GROUP BY m.movie_id
      `,
      params,
    );

    const mapped = res.rows.map<CatalogCandidateRecord>((row) => {
      const aliases = row.aliases ?? [];
      let exactMatchKind: 'EXACT_TITLE' | 'EXACT_ALIAS' | null = null;
      if (normalizedQuery) {
        if (
          normalizeVietnameseText(row.title) === normalizedQuery ||
          (row.original_title &&
            normalizeVietnameseText(row.original_title) === normalizedQuery)
        ) {
          exactMatchKind = 'EXACT_TITLE';
        } else if (
          aliases.some((a) => normalizeVietnameseText(a) === normalizedQuery)
        ) {
          exactMatchKind = 'EXACT_ALIAS';
        }
      }

      return {
        movieId: row.movie_id,
        slug: row.slug,
        title: row.title,
        ...(row.original_title ? { originalTitle: row.original_title } : {}),
        synopsis: row.synopsis,
        genres: row.genres ?? [],
        formats: row.formats ?? [],
        aliases,
        durationMinutes: row.duration_minutes,
        ageRating: row.age_rating,
        releaseStatus: row.release_status,
        ...(formatDateOnly(row.release_date)
          ? { releaseDate: formatDateOnly(row.release_date) }
          : {}),
        ...(row.poster_url ? { posterUrl: row.poster_url } : {}),
        ...(row.backdrop_url ? { backdropUrl: row.backdrop_url } : {}),
        catalogVersion: Number(row.catalog_version),
        contentHash: row.content_hash,
        isPublished: row.is_published,
        exactMatchKind,
      };
    });

    if (normalizedQuery && !input.movieIds) {
      const tokens = normalizedQuery.split(/\s+/);
      return mapped.filter((c) => {
        if (c.exactMatchKind) return true;
        const names = [c.title, c.originalTitle ?? '', ...c.aliases].map(normalizeVietnameseText);
        if (input.matchScope === 'NAME') {
          return names.some((name) => tokens.every((token) => name.includes(token)));
        }
        const haystack = [...names, ...c.genres.map(normalizeVietnameseText), normalizeVietnameseText(c.synopsis)].join(' ');
        return tokens.every((t) => haystack.includes(t));
      });
    }

    return mapped;
  }

  async updatePublication(
    movieId: string,
    input: PublicationUpdateInput,
  ): Promise<{ movieId: string; catalogVersion: number; eventId: string } | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<MovieRow>(
        'SELECT * FROM movies WHERE movie_id = $1 FOR UPDATE',
        [movieId],
      );
      const row = existing.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return null;
      }

      const nextVersion = Number(row.catalog_version) + 1;
      const nextSynopsis = input.synopsis ?? row.synopsis;
      const nextHash = `sha256:${createHash('sha256')
        .update(
          JSON.stringify({
            movieId,
            title: row.title,
            synopsis: nextSynopsis,
            releaseStatus: input.releaseStatus,
            isPublished: input.isPublished,
            version: nextVersion,
          }),
        )
        .digest('hex')
        .slice(0, 32)}`;

      await client.query(
        `UPDATE movies
         SET is_published = $2,
             release_status = $3,
             synopsis = $4,
             catalog_version = $5,
             content_hash = $6,
             updated_at = NOW()
         WHERE movie_id = $1`,
        [
          movieId,
          input.isPublished,
          input.releaseStatus,
          nextSynopsis,
          nextVersion,
          nextHash,
        ],
      );

      await client.query(
        `INSERT INTO movie_release_snapshots (
          snapshot_id, movie_id, catalog_version, release_status, snapshot_json
        ) VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          `snap_${movieId}_v${nextVersion}_${randomUUID().slice(0, 8)}`,
          movieId,
          nextVersion,
          input.releaseStatus,
          JSON.stringify({
            movieId,
            title: row.title,
            releaseStatus: input.releaseStatus,
            isPublished: input.isPublished,
            catalogVersion: nextVersion,
          }),
        ],
      );

      const isTombstone = !input.isPublished || input.releaseStatus === 'UNPUBLISHED';
      const eventId = `evt_${randomUUID()}`;
      const eventType = isTombstone
        ? 'MOVIE_PUBLICATION_TOMBSTONE'
        : 'MOVIE_PUBLICATION_UPSERT';

      await client.query(
        `INSERT INTO outbox_events (
          event_id, aggregate_type, aggregate_id, event_type, payload_json
        ) VALUES ($1, 'Movie', $2, $3, $4::jsonb)`,
        [
          eventId,
          movieId,
          eventType,
          JSON.stringify({
            eventId,
            eventType,
            movieId,
            catalogVersion: nextVersion,
            contentHash: nextHash,
            targetGeneration: input.targetGeneration ?? 1,
            modelName: '@cf/qwen/qwen3-embedding-0.6b',
            preprocessVersion: 'v1',
            vectorSpace: 'qwen3-1024-cosine',
            isTombstone,
            occurredAt: new Date().toISOString(),
          }),
        ],
      );

      await client.query('COMMIT');
      return { movieId, catalogVersion: nextVersion, eventId };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
