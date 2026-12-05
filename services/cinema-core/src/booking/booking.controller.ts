import crypto from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import type {
  BookingOperationType,
  CreateOrderCommand,
  CreateQuoteRequest,
  ReleaseOrderCommand,
} from '@platform/contracts';
import type { SessionFreshnessGuard } from '../auth/session-freshness.guard.ts';
import type { CinemaCoreConfig } from '../config/env.ts';
import { recordPreClaimDenialAudit } from './audit.ts';
import {
  buildBookingErrorResult,
  extractBearerToken,
  mapGuardDenialToBookingError,
  type CoreBookingResult,
} from './errors.ts';
import {
  createOrder,
  lookupActiveHold,
  lookupOperationForSubject,
  readOrder,
  releaseOrder,
} from './order-service.ts';
import { checkOrderPurchaseReadiness } from './purchase-readiness.ts';
import { createQuoteForShowtime } from './quote-service.ts';
import {
  BOOKING_SSE_CHANNEL_PREFIX,
  BookingSeatEventBus,
} from './seat-events.ts';
import { getShowtimeSnapshot } from './snapshot.ts';
import { loadShowtimeById } from './source-repository.ts';

export const BOOKING_RUNTIME_DEPS = Symbol('BOOKING_RUNTIME_DEPS');

export interface BookingRuntimeDeps {
  config: CinemaCoreConfig;
  pool: pg.Pool;
  redis?: Redis;
  seatRedis?: Redis;
  guard: SessionFreshnessGuard;
  eventBus: BookingSeatEventBus;
}

function sendCoreResult<T>(
  reply: FastifyReply,
  res: CoreBookingResult<T>,
  options: { privateNoStore?: boolean } = {}
): void {
  if (options.privateNoStore) {
    reply.header('Cache-Control', 'private, no-store');
  }
  if (res.ok) {
    reply.status(res.httpStatus).send(res.data);
  } else {
    reply.status(res.httpStatus).send(res.error);
  }
}

function parsePositiveQueryInt(raw: string | undefined): { valid: true; value: number } | { valid: false } {
  if (raw === undefined) return { valid: true, value: 1 };
  if (!/^[1-9]\d*$/.test(raw)) return { valid: false };
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return { valid: false };
  return { valid: true, value: parsed };
}

/**
 * Authoritative HTTP JSON v1 controller for B-01 Core Booking Engine (ADR-0036 NestJS + Fastify).
 */
@Controller('api/v1/booking')
export class BookingController {
  @Inject(BOOKING_RUNTIME_DEPS)
  private readonly deps!: BookingRuntimeDeps;

  @Get('showtimes/:showtimeId/snapshot')
  async getSnapshot(
    @Param('showtimeId') showtimeId: string,
    @Res() reply: FastifyReply
  ): Promise<void> {
    const res = await getShowtimeSnapshot(this.deps.pool, showtimeId);
    reply.header('Cache-Control', 'no-store');
    sendCoreResult(reply, res);
  }

  @Get('showtimes/:showtimeId/events')
  async streamShowtimeEvents(
    @Param('showtimeId') showtimeId: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply
  ): Promise<void> {
    const showtime = await loadShowtimeById(this.deps.pool, showtimeId);
    if (!showtime) {
      sendCoreResult(
        reply,
        buildBookingErrorResult({
          code: 'SHOWTIME_NOT_FOUND',
          message: 'Không tìm thấy suất chiếu yêu cầu.',
        })
      );
      return;
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    raw.write(': connected\n\n');

    const seenEventIds = new Set<string>();
    const writeEvent = (ev: unknown) => {
      if (raw.destroyed || raw.writableEnded) return;
      const e = ev as { eventId?: string; eventType?: string };
      if (e.eventId) {
        if (seenEventIds.has(e.eventId)) return;
        seenEventIds.add(e.eventId);
        if (seenEventIds.size > 500) {
          const oldest = seenEventIds.values().next().value;
          if (oldest) seenEventIds.delete(oldest);
        }
      }
      raw.write(`event: ${e.eventType ?? 'SHOWTIME_SNAPSHOT_INVALIDATED'}\n`);
      if (e.eventId) raw.write(`id: ${e.eventId}\n`);
      raw.write(`data: ${JSON.stringify(ev)}\n\n`);
    };

    const unsubLocal = this.deps.eventBus.subscribeShowtime(showtimeId, writeEvent);
    let redisSub: Redis | null = null;
    if (this.deps.redis) {
      try {
        redisSub = this.deps.redis.duplicate();
        const channel = `${BOOKING_SSE_CHANNEL_PREFIX}${showtimeId}`;
        redisSub.on('message', (_ch: string, payload: string) => {
          try {
            writeEvent(JSON.parse(payload));
          } catch {
            // Ignore malformed messages on advisory SSE relay
          }
        });
        await redisSub.subscribe(channel);
      } catch {
        redisSub = null;
      }
    }

    const pingTimer = setInterval(() => {
      if (!raw.destroyed && !raw.writableEnded) {
        raw.write(': ping\n\n');
      }
    }, 15_000);

    const cleanup = () => {
      clearInterval(pingTimer);
      unsubLocal();
      if (redisSub) {
        redisSub.unsubscribe().catch(() => undefined);
        redisSub.quit().catch(() => undefined);
        redisSub = null;
      }
    };

    req.raw.on('close', cleanup);
    raw.on('close', cleanup);
  }

  @Post('showtimes/:showtimeId/quotes')
  async createQuote(
    @Param('showtimeId') showtimeId: string,
    @Req() req: FastifyRequest,
    @Body() body: CreateQuoteRequest | Record<string, unknown>,
    @Res() reply: FastifyReply
  ): Promise<void> {
    const jwt = extractBearerToken(req.headers.authorization);
    const res = await createQuoteForShowtime({
      pool: this.deps.pool,
      guard: this.deps.guard,
      assertionJwt: jwt,
      showtimeId,
      request: body ?? {},
    });
    sendCoreResult(reply, res, { privateNoStore: true });
  }

  @Post('orders')
  async createOrderRoute(
    @Req() req: FastifyRequest,
    @Body() body: CreateOrderCommand | Record<string, unknown>,
    @Res() reply: FastifyReply
  ): Promise<void> {
    const jwt = extractBearerToken(req.headers.authorization);
    const res = await createOrder({
      pool: this.deps.pool,
      guard: this.deps.guard,
      redis: this.deps.seatRedis,
      eventBus: this.deps.eventBus,
      ownerInstanceId: this.deps.config.instanceId,
      assertionJwt: jwt,
      command: body ?? {},
    });
    sendCoreResult(reply, res, { privateNoStore: true });
  }

  @Post('orders/:orderId/release')
  async releaseOrderRoute(
    @Param('orderId') orderId: string,
    @Req() req: FastifyRequest,
    @Body() body: ReleaseOrderCommand | Record<string, unknown>,
    @Res() reply: FastifyReply
  ): Promise<void> {
    const jwt = extractBearerToken(req.headers.authorization);
    const res = await releaseOrder({
      pool: this.deps.pool,
      guard: this.deps.guard,
      redis: this.deps.redis,
      eventBus: this.deps.eventBus,
      ownerInstanceId: this.deps.config.instanceId,
      assertionJwt: jwt,
      orderId,
      command: body ?? {},
    });
    sendCoreResult(reply, res, { privateNoStore: true });
  }

  @Get('orders/:orderId')
  async getOrderRoute(
    @Param('orderId') orderId: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply
  ): Promise<void> {
    const jwt = extractBearerToken(req.headers.authorization);
    const res = await readOrder({
      pool: this.deps.pool,
      guard: this.deps.guard,
      assertionJwt: jwt,
      orderId,
    });
    sendCoreResult(reply, res, { privateNoStore: true });
  }

  @Get('me/active-hold')
  async getActiveHoldRoute(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply
  ): Promise<void> {
    const jwt = extractBearerToken(req.headers.authorization);
    const res = await lookupActiveHold({
      pool: this.deps.pool,
      guard: this.deps.guard,
      assertionJwt: jwt,
    });
    sendCoreResult(reply, res, { privateNoStore: true });
  }

  @Get('operations/:type/:operationId')
  async getOperationRoute(
    @Param('type') operationType: BookingOperationType | string,
    @Param('operationId') operationId: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply
  ): Promise<void> {
    const jwt = extractBearerToken(req.headers.authorization);
    const res = await lookupOperationForSubject({
      pool: this.deps.pool,
      guard: this.deps.guard,
      assertionJwt: jwt,
      operationType,
      operationId,
    });
    sendCoreResult(reply, res, { privateNoStore: true });
  }

  @Get('orders/:orderId/purchase-readiness')
  async getPurchaseReadinessRoute(
    @Param('orderId') orderId: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply
  ): Promise<void> {
    const query = (req.query ?? {}) as {
      expectedRevision?: string;
      expectedPurchaseGeneration?: string;
    };
    const revParsed = parsePositiveQueryInt(query.expectedRevision);
    const genParsed = parsePositiveQueryInt(query.expectedPurchaseGeneration);
    if (!revParsed.valid || !genParsed.valid) {
      sendCoreResult(
        reply,
        buildBookingErrorResult({
          code: 'INVALID_INPUT',
          message: 'Tham số expectedRevision và expectedPurchaseGeneration phải là số nguyên dương hợp lệ.',
        }),
        { privateNoStore: true }
      );
      return;
    }

    const jwt = extractBearerToken(req.headers.authorization);
    if (!jwt) {
      await recordPreClaimDenialAudit(this.deps.pool, {
        eventId: crypto.randomUUID(),
        serviceName: 'cinema-core',
        environment: this.deps.config.nodeEnv,
        subjectUserId: null,
        isAuthenticated: false,
        entitlementScope: null,
        actionCode: 'CREATE_PAYMENT_INTENT',
        targetRef: orderId,
        decisionOutcome: 'DENIED',
        reasonCode: 'AUTH_REQUIRED',
        requestRef: null,
        operationId: null,
      });
      sendCoreResult(
        reply,
        buildBookingErrorResult({ code: 'AUTH_REQUIRED', message: 'Cần xác thực.' }),
        { privateNoStore: true }
      );
      return;
    }

    const localJwt = this.deps.guard.verifyAssertionJwt(jwt);
    if (!localJwt.valid) {
      await recordPreClaimDenialAudit(this.deps.pool, {
        eventId: crypto.randomUUID(),
        serviceName: 'cinema-core',
        environment: this.deps.config.nodeEnv,
        subjectUserId: null,
        isAuthenticated: false,
        entitlementScope: null,
        actionCode: 'CREATE_PAYMENT_INTENT',
        targetRef: orderId,
        decisionOutcome: 'DENIED',
        reasonCode: 'INVALID_AUTH_CLAIM',
        requestRef: null,
        operationId: null,
      });
      sendCoreResult(
        reply,
        buildBookingErrorResult({ code: 'INVALID_AUTH_CLAIM', message: 'Assertion không hợp lệ.' }),
        { privateNoStore: true }
      );
      return;
    }

    const ownerLookup = await this.deps.pool.query<{ subject_user_id: string }>(
      `SELECT subject_user_id::text FROM booking_orders WHERE order_id = $1`,
      [orderId]
    );
    const existingOwnerUserId = ownerLookup.rows[0]?.subject_user_id ?? null;

    const decision = await this.deps.guard.authorizeCoreRequest({
      assertionJwt: jwt,
      action: 'CREATE_PAYMENT_INTENT',
      resourceOwnerUserId: existingOwnerUserId ?? localJwt.claims.sub,
    });

    if (!decision.allowed) {
      const isCrossOwner =
        decision.code === 'FORBIDDEN' &&
        existingOwnerUserId !== null &&
        existingOwnerUserId !== localJwt.claims.sub;
      const responseError = isCrossOwner
        ? buildBookingErrorResult({ code: 'ORDER_NOT_FOUND', message: 'Không tìm thấy đơn chờ mua.' })
        : mapGuardDenialToBookingError(decision.code);

      await recordPreClaimDenialAudit(this.deps.pool, {
        eventId: crypto.randomUUID(),
        serviceName: 'cinema-core',
        environment: this.deps.config.nodeEnv,
        subjectUserId: localJwt.claims.sub,
        isAuthenticated: true,
        entitlementScope: localJwt.claims.accountStatus,
        actionCode: 'CREATE_PAYMENT_INTENT',
        targetRef: orderId,
        decisionOutcome: 'DENIED',
        reasonCode: isCrossOwner ? 'RESOURCE_FORBIDDEN' : responseError.error.code,
        requestRef: null,
        operationId: null,
      });

      sendCoreResult(reply, responseError, { privateNoStore: true });
      return;
    }

    const readiness = await checkOrderPurchaseReadiness({
      db: this.deps.pool,
      subjectUserId: decision.claims.sub,
      orderId,
      expectedRevision: revParsed.value,
      expectedPurchaseGeneration: genParsed.value,
      accountStatus: decision.claims.accountStatus,
      emailVerified: decision.claims.emailVerified,
    });
    reply.header('Cache-Control', 'private, no-store');
    if (!readiness) {
      sendCoreResult(
        reply,
        buildBookingErrorResult({ code: 'ORDER_NOT_FOUND', message: 'Không tìm thấy đơn chờ mua.' }),
        { privateNoStore: true }
      );
      return;
    }
    reply.status(200).send(readiness);
  }
}

export interface BookingRaceDriverAdapter {
  readOrder(input: { assertionJwt: string; orderId: string }): Promise<{ httpStatus: number; code?: string }>;
  lookupOperation(input: {
    assertionJwt: string;
    operationType: BookingOperationType;
    operationId: string;
  }): Promise<{ httpStatus: number; code?: string }>;
  createOrder(input: {
    assertionJwt: string;
    showtimeId: string;
    seatIds: string[];
    operationId: string;
    confirmationId: string;
  }): Promise<{ httpStatus: number; code?: string; orderId?: string; holdId?: string }>;
  reviseOrder(input: {
    assertionJwt: string;
    orderId: string;
    baseRevision: number;
    operationId: string;
    confirmationId: string;
  }): Promise<{ httpStatus: number; code?: string }>;
  releaseOrder(input: {
    assertionJwt: string;
    orderId: string;
    baseRevision: number;
    holdId: string;
    operationId: string;
  }): Promise<{ httpStatus: number; code?: string }>;
}

export function createRaceDriverAdapter(deps: {
  pool: pg.Pool;
  guard: SessionFreshnessGuard;
  redis?: Redis;
  ownerInstanceId?: string;
}): BookingRaceDriverAdapter {
  const ownerInstanceId = deps.ownerInstanceId ?? 'race-driver-core';
  return {
    async readOrder(input) {
      const res = await readOrder({
        pool: deps.pool,
        guard: deps.guard,
        assertionJwt: input.assertionJwt,
        orderId: input.orderId,
      });
      return res.ok
        ? { httpStatus: res.httpStatus }
        : { httpStatus: res.httpStatus, code: res.error.code };
    },

    async lookupOperation(input) {
      const res = await lookupOperationForSubject({
        pool: deps.pool,
        guard: deps.guard,
        assertionJwt: input.assertionJwt,
        operationType: input.operationType,
        operationId: input.operationId,
      });
      return res.ok
        ? { httpStatus: res.httpStatus }
        : { httpStatus: res.httpStatus, code: res.error.code };
    },

    async createOrder(input) {
      const quoteRes = await createQuoteForShowtime({
        pool: deps.pool,
        guard: deps.guard,
        assertionJwt: input.assertionJwt,
        showtimeId: input.showtimeId,
        request: { seatIds: input.seatIds, combos: [] },
      });
      if (!quoteRes.ok) {
        return { httpStatus: quoteRes.httpStatus, code: quoteRes.error.code };
      }
      const orderRes = await createOrder({
        pool: deps.pool,
        guard: deps.guard,
        redis: deps.redis,
        ownerInstanceId,
        assertionJwt: input.assertionJwt,
        command: {
          operationId: input.operationId,
          confirmationId: input.confirmationId,
          quoteId: quoteRes.data.quoteId,
          quoteVersion: quoteRes.data.quoteVersion,
          admissionAck: {
            policyVersion: quoteRes.data.admissionPolicy.version,
            acknowledgedGroupEligibility: true,
          },
        },
      });
      if (!orderRes.ok) {
        return { httpStatus: orderRes.httpStatus, code: orderRes.error.code };
      }
      const data = orderRes.data as { orderId?: string; holdId?: string };
      return { httpStatus: orderRes.httpStatus, orderId: data.orderId, holdId: data.holdId };
    },

    async reviseOrder() {
      return { httpStatus: 503, code: 'BOOKING_TEMPORARILY_UNAVAILABLE' };
    },

    async releaseOrder(input) {
      const res = await releaseOrder({
        pool: deps.pool,
        guard: deps.guard,
        redis: deps.redis,
        ownerInstanceId,
        assertionJwt: input.assertionJwt,
        orderId: input.orderId,
        command: {
          operationId: input.operationId,
          baseRevision: input.baseRevision,
          holdId: input.holdId,
        },
      });
      return res.ok
        ? { httpStatus: res.httpStatus }
        : { httpStatus: res.httpStatus, code: res.error.code };
    },
  };
}
