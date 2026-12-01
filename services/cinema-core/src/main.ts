import 'reflect-metadata';
import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Module,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import {
  AccountLifecycleEventSchema,
  DiscoveryQuerySchema,
  DiscoverySignalRequestSchema,
  PersonalizationResetRequestSchema,
  PersonalizationStateUpdateRequestSchema,
  SelectionRequestSchema,
  type PersonalizationScopeType,
  type PersonalizationState,
} from '@platform/contracts';
import type { FastifyReply } from 'fastify';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { AccountPreferencesStore } from './discovery/account-preferences.ts';
import { CatalogOwnerClient } from './discovery/catalog-http-client.ts';
import { CheckSelectionService } from './discovery/check-selection.ts';
import { DiscoverySignalsService } from './discovery/discovery-signals.ts';
import {
  GuestLeaseStore,
  InMemoryLeaseKv,
  RedisLeaseKv,
  type LeaseKvAdapter,
} from './discovery/guest-lease.ts';
import { LearnProfileService } from './discovery/learn-profile.ts';
import {
  PublicShowtimesRepository,
  resolveClockNow,
} from './discovery/public-showtimes.ts';
import { PurgeExpiredService } from './discovery/purge-expired.ts';
import { rankWithPersonalizationTieBreak } from './discovery/rank-discovery.ts';
import { ResetProfileService } from './discovery/reset-profile.ts';
import { DiscoverySearchService } from './discovery/search-results.ts';
import {
  SemanticSearchAdapter,
  type SemanticProviderMode,
} from './discovery/semantic-search.ts';
import { runCinemaCoreMigrations } from './db/migrate.ts';
import { seedCinemaCoreDiscoveryFixtures } from './db/seed.ts';

export const CORE_POOL = Symbol('CORE_POOL');
export const CORE_INTERNAL_KEY = Symbol('CORE_INTERNAL_KEY');
export const CATALOG_OWNER_CLIENT = Symbol('CATALOG_OWNER_CLIENT');
export const SHOWTIMES_REPO = Symbol('SHOWTIMES_REPO');
export const SELECTION_SERVICE = Symbol('SELECTION_SERVICE');
export const SEARCH_SERVICE = Symbol('SEARCH_SERVICE');
export const ACCOUNT_PREFS = Symbol('ACCOUNT_PREFS');
export const GUEST_LEASE = Symbol('GUEST_LEASE');
export const SIGNALS_SERVICE = Symbol('SIGNALS_SERVICE');
export const RESET_PROFILE_SERVICE = Symbol('RESET_PROFILE_SERVICE');
export const LEARN_PROFILE_SERVICE = Symbol('LEARN_PROFILE_SERVICE');
export const PURGE_SERVICE = Symbol('PURGE_SERVICE');

export interface CinemaCoreAppOptions {
  pool?: Pool;
  fencePool?: Pool;
  leaseKv?: LeaseKvAdapter;
  catalogServiceUrl?: string;
  communityServiceUrl?: string;
  typesenseUrl?: string;
  typesenseApiKey?: string;
  collectionPrefix?: string;
  semanticMode?: SemanticProviderMode;
  internalServiceKey?: string;
}

@Controller()
export class PublicDiscoveryController {
  private readonly showtimesRepo: PublicShowtimesRepository;
  private readonly selectionService: CheckSelectionService;
  private readonly searchService: DiscoverySearchService;
  private readonly accountPrefs: AccountPreferencesStore;
  private readonly guestLease: GuestLeaseStore;
  private readonly signalsService: DiscoverySignalsService;
  private readonly resetService: ResetProfileService;
  private readonly learnService: LearnProfileService;
  private readonly purgeService: PurgeExpiredService;
  private readonly internalKey: string;

  constructor(
    @Inject(SHOWTIMES_REPO) showtimesRepo: PublicShowtimesRepository,
    @Inject(SELECTION_SERVICE) selectionService: CheckSelectionService,
    @Inject(SEARCH_SERVICE) searchService: DiscoverySearchService,
    @Inject(ACCOUNT_PREFS) accountPrefs: AccountPreferencesStore,
    @Inject(GUEST_LEASE) guestLease: GuestLeaseStore,
    @Inject(SIGNALS_SERVICE) signalsService: DiscoverySignalsService,
    @Inject(RESET_PROFILE_SERVICE) resetService: ResetProfileService,
    @Inject(LEARN_PROFILE_SERVICE) learnService: LearnProfileService,
    @Inject(PURGE_SERVICE) purgeService: PurgeExpiredService,
    @Inject(CORE_INTERNAL_KEY) internalKey: string,
  ) {
    this.showtimesRepo = showtimesRepo;
    this.selectionService = selectionService;
    this.searchService = searchService;
    this.accountPrefs = accountPrefs;
    this.guestLease = guestLease;
    this.signalsService = signalsService;
    this.resetService = resetService;
    this.learnService = learnService;
    this.purgeService = purgeService;
    this.internalKey = internalKey;
  }

  private guardInternal(
    headers: Record<string, string | string[] | undefined>,
    reply: FastifyReply,
  ): boolean {
    const fault =
      process.env.NODE_ENV !== 'production'
        ? (headers['x-test-fault-inject'] as string | undefined) ??
          process.env.D01_FAULT_INJECT
        : undefined;
    if (fault === 'core' || fault === 'cinema-core') {
      reply.code(503).send({
        error: { code: 'CORE_DEGRADED', message: 'Injected cinema-core fault.' },
      });
      return false;
    }
    if (this.internalKey && headers['x-internal-service-key'] !== this.internalKey) {
      reply.code(401).send({
        error: {
          code: 'UNAUTHORIZED_INTERNAL_CALL',
          message: 'Missing or invalid internal service key.',
        },
      });
      return false;
    }
    return true;
  }

  private parseScopeHeaders(headers: Record<string, string | string[] | undefined>): {
    scopeType: PersonalizationScopeType;
    scopeMarker: string;
    accountId?: string;
    guestLeaseId?: string;
    accountStatus?: string;
  } {
    const raw = headers['x-discovery-scope-type'] as string | undefined;
    const scopeType: PersonalizationScopeType =
      raw === 'ACCOUNT' || raw === 'GUEST' ? raw : 'PUBLIC';
    return {
      scopeType,
      scopeMarker:
        (headers['x-discovery-scope-marker'] as string | undefined) ?? 'public:default',
      accountId: headers['x-discovery-account-id'] as string | undefined,
      guestLeaseId: headers['x-discovery-guest-lease-id'] as string | undefined,
      accountStatus: headers['x-discovery-account-status'] as string | undefined,
    };
  }

  @Get('/healthz')
  health() {
    return { status: 'ok', service: 'cinema-core' };
  }

  @Get('/readyz')
  async ready(@Res() reply: FastifyReply) {
    try {
      const ok = await this.showtimesRepo.checkReady();
      if (!ok) {
        return reply.code(503).send({ ready: false, service: 'cinema-core' });
      }
      return reply.code(200).send({ ready: true, service: 'cinema-core' });
    } catch {
      return reply.code(503).send({ ready: false, service: 'cinema-core' });
    }
  }

  @Get('/internal/public/cinemas')
  async listCinemas(
    @Query('city') city: string | undefined,
    @Query('format') format: string | undefined,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;
    const cinemas = await this.showtimesRepo.listCinemas({ city, format });
    return reply.code(200).send({ cinemas });
  }

  @Get('/internal/public/cinemas/:idOrSlug')
  async getCinemaDetail(
    @Param('idOrSlug') idOrSlug: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;
    const detail = await this.showtimesRepo.getCinemaDetail(idOrSlug, {
      now: resolveClockNow(headers['x-test-clock-iso'] as string | undefined),
      testFault: headers['x-test-fault-inject'] as string | undefined,
    });
    if (!detail) {
      return reply.code(404).send({
        error: { code: 'CINEMA_NOT_FOUND', message: 'Cinema not found.' },
      });
    }
    return reply.code(200).send({ cinema: detail });
  }

  @Get('/internal/public/showtimes')
  async listShowtimes(
    @Query('movieId') movieId: string | undefined,
    @Query('cinemaId') cinemaId: string | undefined,
    @Query('localDate') localDate: string | undefined,
    @Query('timeFrom') timeFrom: string | undefined,
    @Query('timeTo') timeTo: string | undefined,
    @Query('format') format: string | undefined,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;

    if ((timeFrom || timeTo) && !localDate) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'localDate is required before filtering by timeFrom or timeTo.',
          path: ['localDate'],
        },
      });
    }
    if (localDate && !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'localDate must match YYYY-MM-DD.', path: ['localDate'] },
      });
    }
    if (timeFrom && !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeFrom)) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'timeFrom must match HH:mm.', path: ['timeFrom'] },
      });
    }
    if (timeTo && !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeTo)) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'timeTo must match HH:mm.', path: ['timeTo'] },
      });
    }
    if (timeFrom && timeTo && timeFrom > timeTo) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'timeTo must be equal to or later than timeFrom.', path: ['timeTo'] },
      });
    }

    const result = await this.showtimesRepo.listShowtimes({
      movieId,
      cinemaId,
      localDate,
      timeFrom,
      timeTo,
      format,
      now: resolveClockNow(headers['x-test-clock-iso'] as string | undefined),
      testFault: headers['x-test-fault-inject'] as string | undefined,
    });
    return reply.code(200).send(result);
  }

  @Post('/internal/public/selection/check')
  async checkSelection(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;
    const parsed = SelectionRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid selection payload.', issues: parsed.error.issues },
      });
    }

    const { statusCode, result } = await this.selectionService.verifySelection(
      parsed.data,
      {
        now: resolveClockNow(headers['x-test-clock-iso'] as string | undefined),
        testFault: headers['x-test-fault-inject'] as string | undefined,
      },
    );
    return reply.code(statusCode).send(result);
  }

  @Post('/internal/discovery/search')
  async searchDiscovery(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;
    const parsed = DiscoveryQuerySchema.safeParse(body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid discovery search query.', issues: parsed.error.issues },
      });
    }

    const scope = this.parseScopeHeaders(headers);
    const page = await this.searchService.search(parsed.data, scope, {
      now: resolveClockNow(headers['x-test-clock-iso'] as string | undefined),
      testFault: headers['x-test-fault-inject'] as string | undefined,
    });
    return reply.code(200).send(page);
  }

  @Get('/internal/discovery/personalization')
  async getPersonalization(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;
    const scope = this.parseScopeHeaders(headers);
    const now = resolveClockNow(headers['x-test-clock-iso'] as string | undefined);

    if (scope.accountStatus === 'PENDING_CLOSURE') {
      const state: PersonalizationState = {
        scopeType: 'PUBLIC',
        scopeMarker: scope.scopeMarker,
        stateRevision: 0,
        mode: 'OFF',
        status: 'PENDING_CLOSURE',
        accountStatus: 'PENDING_CLOSURE',
        guestLease: null,
        learnedSummary: { preferredGenres: [], preferredCinemas: [], preferredFormats: [], signalCount: 0 },
        issues: [],
      };
      return reply.code(200).send(state);
    }

    if (scope.scopeType === 'ACCOUNT' && scope.accountId) {
      const state = await this.accountPrefs.getState(scope.accountId);
      return reply.code(200).send(state);
    }

    const guestState = await this.guestLease.getState(scope.guestLeaseId, now);
    return reply.code(200).send(guestState);
  }

  @Post('/internal/discovery/personalization/state')
  async updatePersonalizationState(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;
    const parsed = PersonalizationStateUpdateRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid state update payload.' },
      });
    }
    const scope = this.parseScopeHeaders(headers);
    const now = resolveClockNow(headers['x-test-clock-iso'] as string | undefined);

    if (scope.accountStatus === 'PENDING_CLOSURE') {
      return reply.code(403).send({
        error: { code: 'ACCOUNT_ACTION_RESTRICTED', message: 'Tài khoản đang chờ xóa nên không thể bật cá nhân hóa.' },
      });
    }

    if (scope.scopeType === 'ACCOUNT' && scope.accountId) {
      try {
        const updated = await this.accountPrefs.setMode(scope.accountId, parsed.data.mode, now);
        return reply.code(200).send(updated);
      } catch (err) {
        const e = err as Error & { statusCode?: number; code?: string };
        return reply.code(e.statusCode ?? 403).send({
          error: { code: e.code ?? 'PERSONALIZATION_RESTRICTED', message: e.message },
        });
      }
    }

    const updatedGuest = await this.guestLease.setMode(
      { leaseId: scope.guestLeaseId, mode: parsed.data.mode },
      now,
    );
    return reply.code(200).send(updatedGuest);
  }

  @Post('/internal/discovery/personalization/reset')
  async resetPersonalization(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;
    const parsed = PersonalizationResetRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid reset payload.' },
      });
    }
    const scope = this.parseScopeHeaders(headers);

    if (scope.scopeType === 'ACCOUNT' && scope.accountId) {
      const resetState = await this.resetService.resetAccountProfile(scope.accountId);
      return reply.code(200).send(resetState);
    }

    if (scope.guestLeaseId) {
      const resetGuest = await this.guestLease.resetLease(scope.guestLeaseId);
      return reply.code(200).send(resetGuest);
    }

    return reply.code(200).send({
      scopeType: 'PUBLIC',
      scopeMarker: 'public:default',
      stateRevision: 0,
      mode: 'OFF',
      status: 'RESET',
      guestLease: null,
      learnedSummary: { preferredGenres: [], preferredCinemas: [], preferredFormats: [], signalCount: 0 },
      issues: [],
    });
  }

  @Post('/internal/discovery/signals')
  async recordDiscoverySignal(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;
    const parsed = DiscoverySignalRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid signal payload.' },
      });
    }
    const scope = this.parseScopeHeaders(headers);
    const now = resolveClockNow(headers['x-test-clock-iso'] as string | undefined);

    if (scope.accountStatus === 'PENDING_CLOSURE') {
      return reply.code(200).send({ accepted: false, reason: 'PENDING_CLOSURE' });
    }

    if (scope.scopeType === 'ACCOUNT' && scope.accountId) {
      const res = await this.signalsService.recordAccountSignal(
        scope.accountId,
        parsed.data,
        now,
      );
      if (res.accepted) {
        await this.learnService.aggregatePendingForAccount(scope.accountId, now);
      }
      return reply.code(200).send(res);
    }

    if (scope.scopeType === 'GUEST' && scope.guestLeaseId) {
      const res = await this.guestLease.recordSignal(
        scope.guestLeaseId,
        parsed.data,
        now,
      );
      return reply.code(200).send(res);
    }

    return reply.code(200).send({ accepted: false, reason: 'PERSONALIZATION_OFF' });
  }

  @Post('/internal/lifecycle/account-events')
  async handleAccountLifecycle(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;
    const parsed = AccountLifecycleEventSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid account lifecycle event.' },
      });
    }
    const result = await this.purgeService.handleAccountLifecycleEvent(parsed.data);
    return reply.code(200).send(result);
  }
}

export async function createCinemaCoreApp(
  options: CinemaCoreAppOptions = {},
): Promise<NestFastifyApplication> {
  const internalKey = (
    options.internalServiceKey ??
    process.env.INTERNAL_SERVICE_KEY ??
    ''
  ).trim();
  const pool =
    options.pool ??
    new Pool({
      connectionString: process.env.CINEMA_CORE_DATABASE_URL,
    });
  const ownPool = !options.pool;

  const fenceUrl = process.env.RECOVERY_FENCE_DATABASE_URL;
  const fencePool = options.fencePool ?? (fenceUrl ? new Pool({ connectionString: fenceUrl }) : undefined);
  const ownFencePool = !options.fencePool && Boolean(fencePool);

  let redisClient: Redis | null = null;
  let leaseKv: LeaseKvAdapter;
  if (options.leaseKv) {
    leaseKv = options.leaseKv;
  } else if (process.env.DISCOVERY_REDIS_URL) {
    redisClient = new Redis(process.env.DISCOVERY_REDIS_URL, { lazyConnect: true });
    leaseKv = new RedisLeaseKv(redisClient);
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('DISCOVERY_REDIS_URL is required in production.');
    }
    leaseKv = new InMemoryLeaseKv();
  }

  const catalogClient = new CatalogOwnerClient({
    catalogServiceUrl: options.catalogServiceUrl ?? process.env.CATALOG_SERVICE_URL,
    internalServiceKey: internalKey,
  });
  const showtimesRepo = new PublicShowtimesRepository(pool, catalogClient);
  const selectionService = new CheckSelectionService(pool, catalogClient);
  const semanticAdapter = new SemanticSearchAdapter({ mode: options.semanticMode });
  const searchService = new DiscoverySearchService({
    catalogClient,
    showtimesRepo,
    semanticAdapter,
    typesenseUrl: options.typesenseUrl ?? process.env.TYPESENSE_URL,
    typesenseApiKey: options.typesenseApiKey ?? process.env.TYPESENSE_API_KEY,
    collectionPrefix: options.collectionPrefix,
    communityServiceUrl: options.communityServiceUrl ?? process.env.COMMUNITY_SERVICE_URL,
    internalServiceKey: internalKey,
  });

  const accountPrefs = new AccountPreferencesStore(pool);
  const guestLease = new GuestLeaseStore(leaseKv);
  const signalsService = new DiscoverySignalsService(pool);
  const resetService = new ResetProfileService(pool);
  const learnService = new LearnProfileService(pool);
  const purgeService = new PurgeExpiredService(pool, fencePool);

  // Tie-break ranking hook enforcing Query-First + Exact-First invariant
  searchService.setPersonalizationHook(async (cards, scope) => {
    if (scope.scopeType === 'ACCOUNT' && scope.accountId) {
      const state = await accountPrefs.getState(scope.accountId);
      if (state.mode === 'ON' && state.status === 'ACTIVE') {
        const ranked = rankWithPersonalizationTieBreak(cards, state.learnedSummary);
        return {
          cards: ranked,
          applied: state.learnedSummary.signalCount > 0,
          stateRevision: state.stateRevision,
        };
      }
      return { cards, applied: false, stateRevision: state.stateRevision };
    }
    if (scope.scopeType === 'GUEST' && scope.guestLeaseId) {
      const state = await guestLease.getState(scope.guestLeaseId);
      if (state.mode === 'ON' && state.status === 'ACTIVE') {
        const ranked = rankWithPersonalizationTieBreak(cards, state.learnedSummary);
        return {
          cards: ranked,
          applied: state.learnedSummary.signalCount > 0,
          stateRevision: state.stateRevision,
        };
      }
      return { cards, applied: false, stateRevision: state.stateRevision };
    }
    return { cards, applied: false, stateRevision: 0 };
  });

  @Module({
    controllers: [PublicDiscoveryController],
    providers: [
      { provide: CORE_POOL, useValue: pool },
      { provide: CORE_INTERNAL_KEY, useValue: internalKey },
      { provide: CATALOG_OWNER_CLIENT, useValue: catalogClient },
      { provide: SHOWTIMES_REPO, useValue: showtimesRepo },
      { provide: SELECTION_SERVICE, useValue: selectionService },
      { provide: SEARCH_SERVICE, useValue: searchService },
      { provide: ACCOUNT_PREFS, useValue: accountPrefs },
      { provide: GUEST_LEASE, useValue: guestLease },
      { provide: SIGNALS_SERVICE, useValue: signalsService },
      { provide: RESET_PROFILE_SERVICE, useValue: resetService },
      { provide: LEARN_PROFILE_SERVICE, useValue: learnService },
      { provide: PURGE_SERVICE, useValue: purgeService },
    ],
  })
  class RuntimeCinemaCoreModule {}

  const app = await NestFactory.create<NestFastifyApplication>(
    RuntimeCinemaCoreModule,
    new FastifyAdapter({ logger: false }),
    { logger: false },
  );
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onClose', async () => {
      if (ownPool) await pool.end();
      if (ownFencePool && fencePool) await fencePool.end();
      if (redisClient) await redisClient.quit().catch(() => {});
    });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

const isMainModule =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith('main.ts');

if (isMainModule) {
  const databaseUrl = process.env.CINEMA_CORE_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('CINEMA_CORE_DATABASE_URL is required.');
  }
  if (
    process.env.NODE_ENV === 'production' &&
    !process.env.INTERNAL_SERVICE_KEY?.trim()
  ) {
    throw new Error('INTERNAL_SERVICE_KEY is required in production.');
  }
  const pool = new Pool({ connectionString: databaseUrl });
  await runCinemaCoreMigrations(pool);
  if (process.env.SEED_D01_FIXTURES === 'true') {
    await seedCinemaCoreDiscoveryFixtures(pool);
  }
  const port = Number(process.env.PORT ?? 4022);
  const host = process.env.HOST ?? '0.0.0.0';
  const app = await createCinemaCoreApp({ pool });
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onClose', async () => {
      await pool.end();
    });
  await app.listen(port, host);
}
