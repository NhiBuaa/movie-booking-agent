import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import benchmarkCorpus from '../src/discovery/benchmark-corpus.json' with { type: 'json' };
import { CatalogOwnerClient } from '../src/discovery/catalog-http-client.ts';
import { PublicShowtimesRepository } from '../src/discovery/public-showtimes.ts';
import { DiscoverySearchService } from '../src/discovery/search-results.ts';
import { SemanticSearchAdapter } from '../src/discovery/semantic-search.ts';
import { runCinemaCoreMigrations } from '../src/db/migrate.ts';
import { seedCinemaCoreDiscoveryFixtures } from '../src/db/seed.ts';

/**
 * T026 Harness (GATED): Runs ONLY synthetic lexical/stub relevance checks here.
 * Real embedding quality measurement (Recall@K, MRR@K, nDCG@K against real Qwen3 vectors)
 * REMAINS BLOCKED until Product Owner approves T019 thresholds and opens T025 provider gate.
 */
describe('T026 Gated Relevance Harness — Synthetic Lexical Contract Verification Only', () => {
  let pgContainer: StartedPostgreSqlContainer | null = null;
  let pool: Pool;
  let mockCatalogServer: Server;
  let catalogUrl = '';

  const seedPublished = [
    {
      movieId: 'mov_chuyen_tau_cuoi_he',
      slug: 'chuyen-tau-cuoi-he',
      title: 'Chuyến tàu cuối hè',
      originalTitle: 'The Last Summer Train',
      synopsis: 'Nhạc công trẻ tìm ký ức trên chuyến tàu đêm ven biển.',
      genres: ['Tâm lý', 'Âm nhạc'],
      formats: ['2D', 'IMAX', 'IMAX Laser', 'Dolby Atmos'],
      aliases: ['Chuyen tau cuoi he', 'Chuyen tau dem'],
      durationMinutes: 118,
      ageRating: 'T13',
      releaseStatus: 'NOW_SHOWING',
      catalogVersion: 1,
      contentHash: 'sha256:ctch',
      isPublished: true,
    },
    {
      movieId: 'mov_thanh_pho_khong_ngu',
      slug: 'thanh-pho-khong-ngu',
      title: 'Thành phố không ngủ',
      originalTitle: 'Sleepless Metropolis',
      synopsis: 'Mật mã đèn neon ban đêm Sài Gòn.',
      genres: ['Hành động', 'Hồi hộp'],
      formats: ['2D', 'IMAX', 'Dolby Atmos'],
      aliases: ['Thanh pho khong ngu'],
      durationMinutes: 126,
      ageRating: 'T16',
      releaseStatus: 'NOW_SHOWING',
      catalogVersion: 1,
      contentHash: 'sha256:tpkn',
      isPublished: true,
    },
    {
      movieId: 'mov_mot_ngay_o_da_lat',
      slug: 'mot-ngay-o-da-lat',
      title: 'Một ngày ở Đà Lạt',
      originalTitle: 'One Day in Dalat',
      synopsis: 'Tình cảm nhẹ nhàng sương mù đồi thông.',
      genres: ['Tình cảm', 'Tâm lý'],
      formats: ['2D'],
      aliases: ['Mot ngay o Da Lat'],
      durationMinutes: 105,
      ageRating: 'P',
      releaseStatus: 'NOW_SHOWING',
      catalogVersion: 1,
      contentHash: 'sha256:mnodl',
      isPublished: true,
    },
    {
      movieId: 'mov_ben_kia_bau_troi',
      slug: 'ben-kia-bau-troi',
      title: 'Bên kia bầu trời',
      originalTitle: 'Beyond the Horizon',
      synopsis: 'Phi hành đoàn giải mã tín hiệu vô tuyến.',
      genres: ['Khoa học viễn tưởng'],
      formats: ['2D', 'IMAX', 'IMAX Laser'],
      aliases: ['Ben kia bau troi'],
      durationMinutes: 138,
      ageRating: 'T13',
      releaseStatus: 'NOW_SHOWING',
      catalogVersion: 1,
      contentHash: 'sha256:bkbt',
      isPublished: true,
    },
  ];

  beforeAll(async () => {
    const externalUrl = process.env.CINEMA_CORE_DATABASE_URL;
    let connectionString: string;
    if (externalUrl) {
      connectionString = externalUrl;
    } else {
      pgContainer = await new PostgreSqlContainer('postgres:16-alpine').start();
      connectionString = pgContainer.getConnectionUri();
    }
    pool = new Pool({ connectionString });
    await runCinemaCoreMigrations(pool, [
      '0001_public_showtimes.sql',
      '0002_search_work.sql',
    ]);
    await seedCinemaCoreDiscoveryFixtures(pool);

    mockCatalogServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/internal/public/movies') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ movies: seedPublished }));
        return;
      }
      if (reqUrl.pathname === '/internal/public/movies/resolve-candidates' && req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const body = JSON.parse(raw || '{}') as { query?: string };
          const norm = (s: string) =>
            s
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .replace(/đ/g, 'd')
              .replace(/Đ/g, 'D')
              .toLowerCase();
          const q = norm(body.query ?? '');
          const list = seedPublished
            .map((m) => ({
              ...m,
              exactMatchKind:
                norm(m.title) === q
                  ? 'EXACT_TITLE'
                  : m.aliases.some((a) => norm(a) === q)
                    ? 'EXACT_ALIAS'
                    : null,
            }))
            .filter(
              (m) =>
                !q ||
                m.exactMatchKind ||
                q
                  .split(/\s+/)
                  .every((t) =>
                    norm(`${m.title} ${m.aliases.join(' ')} ${m.synopsis} ${m.formats.join(' ')}`).includes(t),
                  ),
            );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ candidates: list }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) =>
      mockCatalogServer.listen(0, '127.0.0.1', () => {
        const a = mockCatalogServer.address();
        if (a && typeof a === 'object') catalogUrl = `http://127.0.0.1:${a.port}`;
        r();
      }),
    );
  });

  afterAll(async () => {
    await pool?.end();
    await pgContainer?.stop();
    await new Promise<void>((r) => mockCatalogServer?.close(() => r()));
  });

  it('guarantees zero unpublished leakage and 100% exact-title / alias Hit@1 across benchmark corpus', async () => {
    const catalogClient = new CatalogOwnerClient({ catalogServiceUrl: catalogUrl });
    const showtimesRepo = new PublicShowtimesRepository(pool, catalogClient);
    const searchService = new DiscoverySearchService({
      catalogClient,
      showtimesRepo,
      semanticAdapter: new SemanticSearchAdapter({ mode: 'cloudflare', realProviderApproved: false }),
    });

    let exactCases = 0;
    let exactHits = 0;

    for (const c of benchmarkCorpus) {
      const page = await searchService.search(
        {
          query: c.query,
          ...(c.localDate ? { localDate: c.localDate } : {}),
        },
        { scopeType: 'PUBLIC', scopeMarker: 'public:default' },
        { now: new Date('2026-12-05T10:00:00+07:00') },
      );

      const ids = page.items.map((i) => i.movieId);
      for (const forbidden of c.forbiddenMovieIds) {
        expect(ids).not.toContain(forbidden);
      }

      if (c.category === 'exact_title' || c.category === 'alias_no_diacritics') {
        exactCases += 1;
        if (ids[0] === c.expectedMovieIds[0]) {
          exactHits += 1;
        }
      }
      if (c.category === 'unpublished_negative') {
        expect(ids).toEqual([]);
      }
    }

    expect(exactCases).toBeGreaterThan(0);
    expect(exactHits).toBe(exactCases);
  });
});
