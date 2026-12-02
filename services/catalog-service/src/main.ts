import Fastify, { type FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { z } from 'zod';
import { CatalogPublicMoviesRepository } from './discovery/public-movies.ts';
import { runCatalogMigrations } from './db/migrate.ts';
import { seedCatalogDiscoveryFixtures } from './db/seed.ts';

export interface CatalogServerOptions {
  pool?: Pool;
  internalServiceKey?: string;
}

const PublicationPatchSchema = z.strictObject({
  isPublished: z.boolean(),
  releaseStatus: z.enum(['NOW_SHOWING', 'COMING_SOON', 'ENDED', 'UNPUBLISHED']),
  synopsis: z.string().max(2000).optional(),
  targetGeneration: z.number().int().positive().optional(),
});

const ResolveCandidatesSchema = z.strictObject({
  query: z.string().trim().max(200).optional(),
  movieIds: z.array(z.string().min(1)).max(100).optional(),
  matchScope: z.literal('NAME').optional(),
});

export function buildCatalogServer(options: CatalogServerOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false });
  const internalKey = (
    options.internalServiceKey ??
    process.env.INTERNAL_SERVICE_KEY ??
    ''
  ).trim();
  const pool =
    options.pool ??
    new Pool({
      connectionString: process.env.CATALOG_DATABASE_URL,
    });
  const ownPool = !options.pool;
  const repo = new CatalogPublicMoviesRepository(pool);

  app.addHook('onRequest', async (req, reply) => {
    if (req.url.startsWith('/internal/')) {
      const fault =
        process.env.NODE_ENV !== 'production'
          ? req.headers['x-test-fault-inject'] ?? process.env.D01_FAULT_INJECT
          : undefined;
      if (fault === 'catalog' || fault === 'catalog-service') {
        return reply.code(503).send({
          error: { code: 'CATALOG_DEGRADED', message: 'Injected catalog fault.' },
        });
      }
      if (internalKey && req.headers['x-internal-service-key'] !== internalKey) {
        return reply.code(401).send({
          error: { code: 'UNAUTHORIZED_INTERNAL_CALL', message: 'Missing or invalid service key.' },
        });
      }
    }
  });

  app.get('/healthz', async () => ({
    status: 'ok',
    service: 'catalog-service',
  }));

  app.get('/readyz', async (_req, reply) => {
    try {
      const ready = await repo.checkReady();
      if (!ready) {
        return reply.code(503).send({ ready: false });
      }
      return { ready: true, service: 'catalog-service' };
    } catch {
      return reply.code(503).send({ ready: false, service: 'catalog-service' });
    }
  });

  app.get('/internal/public/movies', async (req) => {
    const query = req.query as Record<string, string | undefined>;
    const ids = query.ids
      ? query.ids
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const allMovies = await repo.listPublishedMovies({
      releaseStatus: query.releaseStatus,
      genre: query.genre,
      format: query.format,
      ids,
    });
    const offset = Math.max(query.cursor ? Number.parseInt(query.cursor, 10) || 0 : 0, 0);
    const limit = query.limit ? Math.min(Math.max(Number.parseInt(query.limit, 10) || 50, 1), 100) : allMovies.length;
    const movies =
      query.cursor !== undefined || query.limit !== undefined
        ? allMovies.slice(offset, offset + limit)
        : allMovies;
    const nextCursor =
      (query.cursor !== undefined || query.limit !== undefined) && offset + movies.length < allMovies.length
        ? String(offset + movies.length)
        : null;
    const collectionRevision = allMovies.reduce(
      (maxVer, m) => Math.max(maxVer, m.catalogVersion ?? 1),
      0,
    );
    return { movies, collectionRevision, nextCursor };
  });

  app.get('/internal/public/movies/:idOrSlug', async (req, reply) => {
    const { idOrSlug } = req.params as { idOrSlug: string };
    const movie = await repo.getPublishedMovieDetail(idOrSlug);
    if (!movie) {
      return reply.code(404).send({
        error: {
          code: 'MOVIE_NOT_PUBLISHED',
          message: 'Movie not found or not currently published.',
        },
      });
    }
    return { movie };
  });

  app.post('/internal/public/movies/resolve-candidates', async (req, reply) => {
    const parsed = ResolveCandidatesSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid candidate lookup payload.' },
      });
    }
    const candidates = await repo.resolveCandidates(parsed.data);
    return { candidates };
  });

  app.post('/internal/public/movies/:movieId/publication', async (req, reply) => {
    const { movieId } = req.params as { movieId: string };
    const parsed = PublicationPatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid publication payload.' },
      });
    }
    const updated = await repo.updatePublication(movieId, parsed.data);
    if (!updated) {
      return reply.code(404).send({
        error: { code: 'MOVIE_NOT_FOUND', message: 'Movie does not exist.' },
      });
    }
    return updated;
  });

  if (ownPool) {
    app.addHook('onClose', async () => {
      await pool.end();
    });
  }

  return app;
}

const isMainModule =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  (process.argv[1]?.endsWith('main.ts') || process.argv[1]?.endsWith('main.js'));

if (isMainModule) {
  const databaseUrl = process.env.CATALOG_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('CATALOG_DATABASE_URL is required.');
  }
  if (process.env.NODE_ENV === 'production' && !process.env.INTERNAL_SERVICE_KEY?.trim()) {
    throw new Error('INTERNAL_SERVICE_KEY is required in production.');
  }
  const pool = new Pool({ connectionString: databaseUrl });
  await runCatalogMigrations(pool);
  if (process.env.SEED_D01_FIXTURES === 'true') {
    await seedCatalogDiscoveryFixtures(pool);
  }
  const port = Number(process.env.PORT ?? 4021);
  const host = process.env.HOST ?? '0.0.0.0';
  const app = buildCatalogServer({ pool });
  app.addHook('onClose', async () => {
    await pool.end();
  });
  await app.listen({ port, host });
}
