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
import { AccountPreferencesStore } from './discovery/personalization/account-preferences.ts';
import { CatalogOwnerClient } from './discovery/catalog-http-client.ts';
import { CheckSelectionService } from './discovery/check-selection.ts';
import {
  DiscoveryDiagnosticsStore,
  type DiagnosticActorRole,
} from './discovery/diagnostics.ts';
import { DiscoverySignalsService } from './discovery/personalization/discovery-signals.ts';
import {
  GuestLeaseStore,
  InMemoryLeaseKv,
  RedisLeaseKv,
  type LeaseKvAdapter,
} from './discovery/personalization/guest-lease.ts';
import { createBullMqIndexPipeline } from './discovery/indexing/index-worker.ts';
import { LearnProfileService } from './discovery/personalization/learn-profile.ts';
import {
  PublicShowtimesRepository,
  resolveClockNow,
} from './discovery/public-showtimes.ts';
import { PublicationProjector } from './discovery/indexing/publication-projector.ts';
import { PurgeExpiredService } from './discovery/personalization/purge-expired.ts';
import { rankWithPersonalizationTieBreak } from './discovery/personalization/rank-discovery.ts';
import { ResetProfileService } from './discovery/personalization/reset-profile.ts';
import { DiscoverySearchService } from './discovery/search-results.ts';
import {
  SemanticSearchAdapter,
  type SemanticProviderMode,
} from './discovery/semantic-search.ts';
import { HttpTypesenseIndexWriter } from './discovery/indexing/typesense-writer.ts';
import { runCinemaCoreMigrations } from './db/migrate.ts';
import { seedCinemaCoreDiscoveryFixtures } from './db/seed.ts';

export const CORE_POOL = Symbol('CORE_POOL');
export const SEARCH_POOL = Symbol('SEARCH_POOL');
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
export const DIAGNOSTICS_STORE = Symbol('DIAGNOSTICS_STORE');

export interface CinemaCoreAppOptions {
  pool?: Pool;
  searchPool?: Pool;
  fencePool?: Pool;
  leaseKv?: LeaseKvAdapter;
  catalogServiceUrl?: string;
  communityServiceUrl?: string;
  typesenseUrl?: string;
  typesenseApiKey?: string;
  collectionPrefix?: string;
  semanticMode?: SemanticProviderMode;
  internalServiceKey?: string;
  diagnosticExportToken?: string;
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
  private readonly diagnosticsStore: DiscoveryDiagnosticsStore;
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
    @Inject(DIAGNOSTICS_STORE) diagnosticsStore: DiscoveryDiagnosticsStore,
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
    this.diagnosticsStore = diagnosticsStore;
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
    emailVerified?: boolean;
    correlationId?: string;
  } {
    const raw = headers['x-discovery-scope-type'] as string | undefined;
    const scopeType: PersonalizationScopeType =
      raw === 'ACCOUNT' || raw === 'GUEST' ? raw : 'PUBLIC';
    const rawEmailVerified = headers['x-discovery-email-verified'] as string | undefined;
    const rawCorr = headers['x-discovery-correlation-id'] as string | undefined;
    return {
      scopeType,
      scopeMarker:
        (headers['x-discovery-scope-marker'] as string | undefined) ?? 'public:default',
      accountId: headers['x-discovery-account-id'] as string | undefined,
      guestLeaseId: headers['x-discovery-guest-lease-id'] as string | undefined,
      accountStatus: headers['x-discovery-account-status'] as string | undefined,
      ...(rawEmailVerified !== undefined
        ? { emailVerified: rawEmailVerified === 'true' }
        : {}),
      ...(rawCorr && /^[a-zA-Z0-9._:-]{1,128}$/.test(rawCorr)
        ? { correlationId: rawCorr }
        : {}),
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
    const scope = this.parseScopeHeaders(headers);
    const now = resolveClockNow(headers['x-test-clock-iso'] as string | undefined);
    const startedAt = Date.now();
    const parsed = SelectionRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      this.diagnosticsStore.record(
        {
          correlationId: scope.correlationId,
          routeTemplate: '/internal/public/selection/check',
          service: 'cinema-core',
          scopeType: scope.scopeType,
          executionMode: 'SELECTION_CHECK',
          completeness: 'PARTIAL',
          outcome: 'REJECTED',
          issueCode: 'VALIDATION_ERROR',
          httpStatus: 400,
          durationMs: Date.now() - startedAt,
          resultCount: 0,
        },
        now,
      );
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid selection payload.', issues: parsed.error.issues },
      });
    }

    const { statusCode, result } = await this.selectionService.verifySelection(
      parsed.data,
      {
        now,
        testFault: headers['x-test-fault-inject'] as string | undefined,
        accountStatus: scope.accountStatus,
        emailVerified: scope.emailVerified,
      },
    );
    this.diagnosticsStore.record(
      {
        correlationId: scope.correlationId,
        routeTemplate: '/internal/public/selection/check',
        service: 'cinema-core',
        scopeType: scope.scopeType,
        executionMode: 'SELECTION_CHECK',
        completeness: result.eligibleForBooking ? 'COMPLETE' : 'PARTIAL',
        outcome: result.eligibleForBooking ? 'SUCCESS' : 'REJECTED',
        issueCode: result.eligibleForBooking ? 'NONE' : 'SELECTION_REJECTED',
        httpStatus: statusCode,
        durationMs: Date.now() - startedAt,
        resultCount: result.eligibleForBooking ? 1 : 0,
      },
      now,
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
    const scope = this.parseScopeHeaders(headers);
    const now = resolveClockNow(headers['x-test-clock-iso'] as string | undefined);
    const startedAt = Date.now();
    const parsed = DiscoveryQuerySchema.safeParse(body ?? {});
    if (!parsed.success) {
      this.diagnosticsStore.record(
        {
          correlationId: scope.correlationId,
          routeTemplate: '/internal/discovery/search',
          service: 'cinema-core',
          scopeType: scope.scopeType,
          executionMode: 'BROWSE',
          completeness: 'PARTIAL',
          outcome: 'REJECTED',
          issueCode: 'VALIDATION_ERROR',
          httpStatus: 400,
          durationMs: Date.now() - startedAt,
          resultCount: 0,
        },
        now,
      );
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid discovery search query.', issues: parsed.error.issues },
      });
    }

    const page = await this.searchService.search(parsed.data, scope, {
      now,
      testFault: headers['x-test-fault-inject'] as string | undefined,
    });
    this.diagnosticsStore.record(
      {
        correlationId: scope.correlationId,
        routeTemplate: '/internal/discovery/search',
        service: 'cinema-core',
        scopeType: scope.scopeType,
        executionMode: page.executionMode,
        completeness: page.completeness,
        outcome: page.completeness === 'COMPLETE' ? 'SUCCESS' : 'PARTIAL',
        issueCode: page.issues[0] ?? 'NONE',
        httpStatus: 200,
        durationMs: Date.now() - startedAt,
        resultCount: page.items.length,
        cursorReset: Boolean(page.cursorResetReason),
      },
      now,
    );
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
        scopeMarker: 'public:default',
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

    try {
      if (scope.scopeType === 'ACCOUNT' && scope.accountId) {
        if (process.env.D01_RECOVERY_UNCONFIRMED === 'true') {
          const unconfirmed = await this.purgeService.reconcileAgainstExternalFence(
            scope.accountId,
          );
          return reply.code(200).send(unconfirmed);
        }
        const state = await this.accountPrefs.getState(scope.accountId);
        return reply.code(200).send(state);
      }

      const guestState = await this.guestLease.getState(scope.guestLeaseId, now);
      return reply.code(200).send(guestState);
    } catch {
      return reply.code(200).send({
        scopeType: 'PUBLIC',
        scopeMarker: 'public:default',
        stateRevision: 0,
        mode: 'OFF',
        status: 'UNCONFIRMED',
        guestLease: null,
        learnedSummary: { preferredGenres: [], preferredCinemas: [], preferredFormats: [], signalCount: 0 },
        issues: ['PERSONALIZATION_UNAVAILABLE', 'PERSONALIZATION_UNCONFIRMED'],
      });
    }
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

    try {
      if (scope.scopeType === 'ACCOUNT' && scope.accountId) {
        const updated = await this.accountPrefs.setMode(
          scope.accountId,
          parsed.data.mode,
          now,
          {
            expectedRevision: parsed.data.expectedRevision,
            operationId: parsed.data.operationId,
          },
        );
        this.diagnosticsStore.record(
          {
            correlationId: scope.correlationId,
            routeTemplate: '/internal/discovery/personalization/state',
            service: 'cinema-core',
            scopeType: scope.scopeType,
            executionMode: 'PERSONALIZATION_CONTROL',
            completeness: 'COMPLETE',
            outcome: 'SUCCESS',
            issueCode: 'NONE',
            httpStatus: 200,
            durationMs: 1,
            resultCount: 1,
          },
          now,
        );
        return reply.code(200).send(updated);
      }

      const updatedGuest = await this.guestLease.setMode(
        {
          leaseId: scope.guestLeaseId,
          mode: parsed.data.mode,
          expectedRevision: parsed.data.expectedRevision,
          operationId: parsed.data.operationId,
        },
        now,
      );
      this.diagnosticsStore.record(
        {
          correlationId: scope.correlationId,
          routeTemplate: '/internal/discovery/personalization/state',
          service: 'cinema-core',
          scopeType: 'GUEST',
          executionMode: 'PERSONALIZATION_CONTROL',
          completeness: 'COMPLETE',
          outcome: 'SUCCESS',
          issueCode: 'NONE',
          httpStatus: 200,
          durationMs: 1,
          resultCount: 1,
        },
        now,
      );
      return reply.code(200).send(updatedGuest);
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      const status = e.statusCode ?? 503;
      return reply.code(status).send({
        error: {
          code: e.code ?? 'PERSONALIZATION_UNAVAILABLE',
          message: e.message,
        },
      });
    }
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
    const now = resolveClockNow(headers['x-test-clock-iso'] as string | undefined);

    try {
      if (scope.scopeType === 'ACCOUNT' && scope.accountId) {
        const resetState = await this.resetService.resetAccountProfile(
          scope.accountId,
          now,
          {
            expectedRevision: parsed.data.expectedRevision,
            operationId: parsed.data.operationId,
          },
        );
        return reply.code(200).send(resetState);
      }

      if (scope.guestLeaseId) {
        const resetGuest = await this.guestLease.resetLease(scope.guestLeaseId, {
          expectedRevision: parsed.data.expectedRevision,
        });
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
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      return reply.code(e.statusCode ?? 503).send({
        error: { code: e.code ?? 'PERSONALIZATION_UNAVAILABLE', message: e.message },
      });
    }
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
    const { snapshot, ...signal } = parsed.data;

    if (scope.accountStatus === 'PENDING_CLOSURE') {
      return reply.code(200).send({ accepted: false, reason: 'PENDING_CLOSURE' });
    }
    if (snapshot.scopeMarker !== scope.scopeMarker ||
        scope.accountStatus === 'LOCKED' || scope.accountStatus === 'DELETED' ||
        scope.accountStatus === 'UNCONFIRMED') {
      return reply.code(200).send({ accepted: false, reason: 'STALE_PERSONALIZATION_STATE' });
    }

    try {
      if (scope.scopeType === 'ACCOUNT' && scope.accountId && snapshot.resetEpoch !== undefined) {
        if (process.env.D01_RECOVERY_UNCONFIRMED === 'true') {
          return reply.code(200).send({ accepted: false, reason: 'PERSONALIZATION_UNCONFIRMED' });
        }
        const res = await this.signalsService.recordAccountSignal(
          scope.accountId,
          signal,
          now,
          { expectedEpoch: snapshot.resetEpoch, expectedRevision: snapshot.stateRevision },
        );
        if (res.accepted) {
          await this.learnService.aggregatePendingForAccount(scope.accountId, now);
        }
        return reply.code(200).send(res);
      }

      if (scope.scopeType === 'GUEST' && scope.guestLeaseId) {
        const res = await this.guestLease.recordSignal(
          scope.guestLeaseId,
          signal,
          now,
          snapshot.stateRevision,
        );
        return reply.code(200).send(res);
      }
    } catch {
      return reply.code(200).send({ accepted: false, reason: 'PERSONALIZATION_UNAVAILABLE' });
    }

    return reply.code(200).send({ accepted: false, reason: 'PERSONALIZATION_OFF' });
  }

  @Get('/internal/discovery/diagnostics')
  async getDiagnostics(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res() reply: FastifyReply,
  ) {
    if (!this.guardInternal(headers, reply)) return;
    const now = resolveClockNow(headers['x-test-clock-iso'] as string | undefined);
    const actorRole = (headers['x-diagnostic-actor-role'] as DiagnosticActorRole | undefined) ?? 'GUEST';
    const token = headers['x-diagnostic-export-token'] as string | undefined;
    try {
      const events = this.diagnosticsStore.queryEvents({ role: actorRole, token }, now);
      return reply.code(200).send({ events });
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      return reply.code(e.statusCode ?? 403).send({
        error: { code: e.code ?? 'FORBIDDEN_DIAGNOSTIC_ACCESS', message: e.message },
      });
    }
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
      max: Number(process.env.CINEMA_CORE_POOL_MAX ?? 15),
    });
  const ownPool = !options.pool;

  // Separate search connection budget per ADR-0035 when pool is runtime-managed.
  const searchPool =
    options.searchPool ??
    options.pool ??
    new Pool({
      connectionString: process.env.CINEMA_CORE_DATABASE_URL,
      max: Number(process.env.SEARCH_POOL_MAX ?? 10),
    });
  const ownSearchPool = !options.searchPool && !options.pool;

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
  const typesenseUrl = options.typesenseUrl ?? process.env.TYPESENSE_URL;
  const typesenseApiKey = options.typesenseApiKey ?? process.env.TYPESENSE_API_KEY;
  const searchService = new DiscoverySearchService({
    pool: searchPool,
    catalogClient,
    showtimesRepo,
    semanticAdapter,
    typesenseUrl,
    typesenseApiKey,
    collectionPrefix: options.collectionPrefix,
    communityServiceUrl: options.communityServiceUrl ?? process.env.COMMUNITY_SERVICE_URL,
    internalServiceKey: internalKey,
  });

  const accountPrefs = new AccountPreferencesStore(pool);
  const guestLease = new GuestLeaseStore(leaseKv);
  const signalsService = new DiscoverySignalsService(pool);
  const resetService = new ResetProfileService(pool, fencePool);
  const learnService = new LearnProfileService(pool);
  const purgeService = new PurgeExpiredService(pool, fencePool);
  const diagnosticsStore = new DiscoveryDiagnosticsStore({
    expectedExportToken:
      options.diagnosticExportToken ?? process.env.DISCOVERY_DIAGNOSTIC_EXPORT_TOKEN ?? internalKey,
  });
  diagnosticsStore.startAutoPurge();

  const purgeTimer = setInterval(() => {
    purgeService.purgeExpiredSignals().catch(() => {});
  }, 15 * 60 * 1000);
  purgeTimer.unref?.();

  let indexPipeline: ReturnType<typeof createBullMqIndexPipeline> | null = null;
  let relayTimer: ReturnType<typeof setInterval> | null = null;
  if (
    typesenseUrl &&
    typesenseApiKey &&
    process.env.DISCOVERY_REDIS_URL &&
    process.env.KAFKA_BROKERS
  ) {
    const writer = new HttpTypesenseIndexWriter({
      baseUrl: typesenseUrl,
      apiKey: typesenseApiKey,
      collectionPrefix: options.collectionPrefix ?? process.env.TYPESENSE_COLLECTION_PREFIX,
    });
    const projector = new PublicationProjector(searchPool, writer);
    await projector
      .ensureGeneration({
        generation: 1,
        collectionName: `${options.collectionPrefix ?? process.env.TYPESENSE_COLLECTION_PREFIX ?? 'd01_dev'}_movies_search_g1`,
        modelName: semanticAdapter.modelName,
        preprocessVersion: semanticAdapter.preprocessVersion,
        vectorSpace: semanticAdapter.vectorSpace,
        vectorDimension: semanticAdapter.dimensions,
        activate: true,
      })
      .catch(() => {});
    indexPipeline = createBullMqIndexPipeline({
      config: {
        redisUrl: process.env.DISCOVERY_REDIS_URL,
        kafkaBrokers: process.env.KAFKA_BROKERS.split(',').map((b) => b.trim()).filter(Boolean),
        kafkaTopic: process.env.KAFKA_CATALOG_TOPIC ?? 'd01.catalog.publication.v1',
      },
      projector,
      catalogClient,
      semanticAdapter,
    });
    indexPipeline.startKafkaConsumer().catch(() => {});
    relayTimer = setInterval(() => {
      indexPipeline?.runRelayPass().catch(() => {});
    }, 30 * 1000);
    relayTimer.unref?.();
  }

  // Tie-break ranking hook enforcing Query-First + Exact-First invariant with fail-closed resilience
  searchService.setPersonalizationHook(async (cards, scope, hookOpts) => {
    const now = hookOpts?.now ?? new Date();
    try {
      if (scope.scopeType === 'ACCOUNT' && scope.accountId) {
        if (process.env.D01_RECOVERY_UNCONFIRMED === 'true') {
          const rec = await purgeService.reconcileAgainstExternalFence(scope.accountId);
          return {
            cards,
            applied: false,
            stateRevision: rec.stateRevision,
            scopeMarker: rec.scopeMarker,
            issues: rec.issues,
          };
        }
        const state = await accountPrefs.getState(scope.accountId);
        if (state.mode === 'ON' && state.status === 'ACTIVE') {
          const ranked = rankWithPersonalizationTieBreak(cards, state.learnedSummary);
          return {
            cards: ranked,
            applied: state.learnedSummary.signalCount > 0,
            stateRevision: state.stateRevision,
            scopeMarker: state.scopeMarker,
          };
        }
        return {
          cards,
          applied: false,
          stateRevision: state.stateRevision,
          scopeMarker: state.scopeMarker,
          issues: state.status === 'UNCONFIRMED' ? ['PERSONALIZATION_UNCONFIRMED'] : undefined,
        };
      }
      if (scope.scopeType === 'GUEST' && scope.guestLeaseId) {
        const state = await guestLease.getState(scope.guestLeaseId, now);
        if (state.mode === 'ON' && state.status === 'ACTIVE') {
          const ranked = rankWithPersonalizationTieBreak(cards, state.learnedSummary);
          return {
            cards: ranked,
            applied: state.learnedSummary.signalCount > 0,
            stateRevision: state.stateRevision,
            scopeMarker: state.scopeMarker,
          };
        }
        return {
          cards,
          applied: false,
          stateRevision: state.stateRevision,
          scopeMarker: state.scopeMarker,
          issues: state.issues.length > 0 ? state.issues : undefined,
        };
      }
      return { cards, applied: false, stateRevision: 0, scopeMarker: 'public:default' };
    } catch {
      return {
        cards,
        applied: false,
        stateRevision: 0,
        scopeMarker: 'public:default',
        issues: ['PERSONALIZATION_UNAVAILABLE', 'PERSONALIZATION_UNCONFIRMED'],
      };
    }
  });

  @Module({
    controllers: [PublicDiscoveryController],
    providers: [
      { provide: CORE_POOL, useValue: pool },
      { provide: SEARCH_POOL, useValue: searchPool },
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
      { provide: DIAGNOSTICS_STORE, useValue: diagnosticsStore },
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
      diagnosticsStore.stopAutoPurge();
      clearInterval(purgeTimer);
      if (relayTimer) clearInterval(relayTimer);
      if (indexPipeline) await indexPipeline.close().catch(() => {});
      if (ownPool) await pool.end();
      if (ownSearchPool) await searchPool.end();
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
  (process.argv[1]?.endsWith('main.ts') || process.argv[1]?.endsWith('main.js'));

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
