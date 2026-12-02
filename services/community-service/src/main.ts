import Fastify, { type FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { CommunityPublicReviewsRepository } from './discovery/public-reviews.ts';
import { runCommunityMigrations } from './db/migrate.ts';
import { seedCommunityDiscoveryFixtures } from './db/seed.ts';

export interface CommunityServerOptions {
  pool?: Pool;
  internalServiceKey?: string;
}

export function buildCommunityServer(
  options: CommunityServerOptions = {},
): FastifyInstance {
  const app = Fastify({ logger: false });
  const internalKey = (
    options.internalServiceKey ??
    process.env.INTERNAL_SERVICE_KEY ??
    ''
  ).trim();
  const pool =
    options.pool ??
    new Pool({
      connectionString: process.env.COMMUNITY_DATABASE_URL,
    });
  const ownPool = !options.pool;
  const repo = new CommunityPublicReviewsRepository(pool);

  app.addHook('onRequest', async (req, reply) => {
    if (req.url.startsWith('/internal/')) {
      const fault =
        process.env.NODE_ENV !== 'production'
          ? req.headers['x-test-fault-inject'] ?? process.env.D01_FAULT_INJECT
          : undefined;
      if (fault === 'community' || fault === 'community-service') {
        return reply.code(503).send({
          error: { code: 'COMMUNITY_DEGRADED', message: 'Injected community fault.' },
        });
      }
      if (internalKey && req.headers['x-internal-service-key'] !== internalKey) {
        return reply.code(401).send({
          error: {
            code: 'UNAUTHORIZED_INTERNAL_CALL',
            message: 'Missing or invalid internal service key.',
          },
        });
      }
    }
  });

  app.get('/healthz', async () => ({
    status: 'ok',
    service: 'community-service',
  }));

  app.get('/readyz', async (_req, reply) => {
    try {
      const ready = await repo.checkReady();
      if (!ready) {
        return reply.code(503).send({ ready: false, service: 'community-service' });
      }
      return { ready: true, service: 'community-service' };
    } catch {
      return reply.code(503).send({ ready: false, service: 'community-service' });
    }
  });

  app.get('/internal/public/movies/:movieId/reviews', async (req) => {
    const { movieId } = req.params as { movieId: string };
    const query = req.query as { limit?: string; cursor?: string };
    const limit = query.limit ? Number.parseInt(query.limit, 10) : 10;
    const offset = query.cursor ? Number.parseInt(query.cursor, 10) : 0;
    return repo.listMovieReviews(movieId, {
      limit: Number.isFinite(limit) ? limit : 10,
      offset: Number.isFinite(offset) ? offset : 0,
    });
  });

  app.get('/internal/public/ratings/summary', async (req) => {
    const query = req.query as { movieIds?: string };
    const movieIds = (query.movieIds ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 100);
    const summaries = await repo.getRatingSummaryBatch(movieIds);
    return { summaries };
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
  const databaseUrl = process.env.COMMUNITY_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('COMMUNITY_DATABASE_URL is required.');
  }
  if (
    process.env.NODE_ENV === 'production' &&
    !process.env.INTERNAL_SERVICE_KEY?.trim()
  ) {
    throw new Error('INTERNAL_SERVICE_KEY is required in production.');
  }
  const pool = new Pool({ connectionString: databaseUrl });
  await runCommunityMigrations(pool);
  if (process.env.SEED_D01_FIXTURES === 'true') {
    await seedCommunityDiscoveryFixtures(pool);
  }
  const port = Number(process.env.PORT ?? 4023);
  const host = process.env.HOST ?? '0.0.0.0';
  const app = buildCommunityServer({ pool });
  app.addHook('onClose', async () => {
    await pool.end();
  });
  await app.listen({ port, host });
}
