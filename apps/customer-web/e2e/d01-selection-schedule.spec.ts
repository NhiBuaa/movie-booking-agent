import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { DiscoveryMovieDetailDto, PublicShowtimeSnippet } from '@platform/contracts';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const require = createRequire(import.meta.url);
const movie = {
  movieId: 'mov_schedule_status',
  slug: 'schedule-status',
  title: 'Phim kiểm lịch chiếu',
  genres: ['Tâm lý'],
  durationMinutes: 100,
  ageRating: 'T13',
  releaseStatus: 'NOW_SHOWING',
  formats: ['IMAX'],
  catalogVersion: 1,
  media: [],
} satisfies DiscoveryMovieDetailDto;
const showtime = {
  showtimeId: 'st_schedule_status',
  movieId: movie.movieId,
  cinemaId: 'cin_test',
  cinemaName: 'Rạp xác nhận',
  startTime: '2026-12-05T12:30:00.000Z',
  localDate: '2026-12-05',
  localTime: '19:30',
  format: 'IMAX',
  basePriceVnd: 180000,
  priceConfirmed: true,
  availableSeatsCount: 20,
  availabilityState: 'AVAILABLE',
  salesState: 'OPEN',
} satisfies PublicShowtimeSnippet;

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test.describe('PR-28-R05 showtime source status at the D-01 selection page', () => {
  let owner: Server;
  let next: ChildProcess;
  let web: string;
  let scenario: 'empty' | 'partial' | 'unavailable' | 'unconfirmed';

  test.beforeAll(async () => {
    owner = createServer((request, response) => {
      const url = new URL(request.url!, 'http://localhost');
      let body: unknown;
      switch (url.pathname) {
        case '/internal/public/movies/schedule-status':
          body = { movie };
          break;
        case '/internal/public/movies':
          body = { movies: [movie] };
          break;
        case '/internal/public/cinemas':
          body = { cinemas: [] };
          break;
        case '/internal/public/showtimes':
          response.statusCode = scenario === 'unavailable' ? 503 : 200;
          body = {
            showtimes: scenario === 'partial' ? [showtime] : [],
            issues: scenario === 'partial' || scenario === 'unconfirmed' ? ['SCHEDULE_UNAVAILABLE'] : [],
          };
          break;
        default:
          response.statusCode = 404;
          body = {};
      }
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(body));
    });
    const ownerUrl = `http://127.0.0.1:${await listen(owner)}`;
    const reservation = createServer();
    const webPort = await listen(reservation);
    await close(reservation);
    web = `http://127.0.0.1:${webPort}`;
    next = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(webPort), '-H', '127.0.0.1'], {
      env: {
        ...process.env,
        CATALOG_SERVICE_URL: ownerUrl,
        CINEMA_CORE_URL: ownerUrl,
        COMMUNITY_SERVICE_URL: '',
        DISCOVERY_STRICT_OWNERS: 'true',
      },
      stdio: 'ignore',
    });
    await expect.poll(async () => {
      try {
        return (await fetch(`${web}/auth/login`)).status;
      } catch {
        return 0;
      }
    }, { timeout: 20_000 }).toBe(200);
  });

  test.afterAll(async () => {
    if (next && next.exitCode === null && next.signalCode === null) {
      const exited = new Promise<void>((resolve) => next.once('exit', () => resolve()));
      next.kill();
      await exited;
    }
    if (owner) await close(owner);
  });

  for (const state of ['empty', 'partial', 'unavailable', 'unconfirmed'] as const) {
    test(`renders ${state} schedule and retains the confirmed movie`, async ({ page }) => {
      scenario = state;
      await page.goto(`${web}/booking/${movie.slug}/seats`);
      await expect(page.getByRole('heading', { name: `Chọn rạp và suất chiếu cho ${movie.title}` })).toBeVisible();
      const empty = page.getByText('Hiện chưa có suất chiếu mở bán nào cho phim này.');
      if (state === 'empty') {
        await expect(empty).toBeVisible();
      } else {
        await expect(empty).toHaveCount(0);
        await expect(page.getByRole('status').filter({ hasText: state === 'partial'
          ? 'Lịch chiếu mới xác nhận được một phần.'
          : 'Chưa thể xác nhận lịch chiếu của phim này.' })).toBeVisible();
      }
      const visibleShowtime = page.getByTestId(`showtime-cta-${showtime.showtimeId}`);
      if (state === 'partial') {
        await expect(visibleShowtime).toBeVisible();
        await expect(visibleShowtime).toHaveAttribute('href', /movieId=mov_schedule_status/);
      } else {
        await expect(visibleShowtime).toHaveCount(0);
      }
      expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);
    });
  }
});
