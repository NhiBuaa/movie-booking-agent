import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import type { IdentityRevocationConsumer } from '../auth/identity-revocation.consumer.ts';
import type { RevocationSyncWorker } from '../auth/revocation-sync-worker.ts';
import type { SessionFreshnessGuard } from '../auth/session-freshness.guard.ts';
import type { CinemaCoreConfig } from '../config/env.ts';
import {
  BOOKING_RUNTIME_DEPS,
  BookingController,
  type BookingRuntimeDeps,
} from './booking.controller.ts';
import {
  BookingKafkaOutboxBridge,
  BookingOutboxPollingRelay,
  BookingSeatEventBus,
} from './seat-events.ts';

@Module({})
export class BookingModule {
  static register(deps: BookingRuntimeDeps): DynamicModule {
    return {
      module: BookingModule,
      controllers: [BookingController],
      providers: [
        {
          provide: BOOKING_RUNTIME_DEPS,
          useValue: deps,
        },
      ],
    };
  }
}

export interface StartCinemaCoreHttpRuntimeOptions {
  config: CinemaCoreConfig;
  pool: pg.Pool;
  redis?: Redis;
  guard: SessionFreshnessGuard;
  syncWorker?: RevocationSyncWorker;
  consumer?: IdentityRevocationConsumer;
  outboxRelayMode?: 'DEBEZIUM_KAFKA' | 'ISOLATED_POLLING_RELAY';
  outboxPollIntervalMs?: number;
  bindHost?: string;
  port?: number;
  https?: { key: string; cert: string };
}

export interface StartedCinemaCoreHttpRuntime {
  baseUrl: string;
  config: CinemaCoreConfig;
  pool: pg.Pool;
  eventBus: BookingSeatEventBus;
  kafkaBridge: BookingKafkaOutboxBridge;
  pollingRelay: BookingOutboxPollingRelay | null;
  outboxRelayMode: 'DEBEZIUM_KAFKA' | 'ISOLATED_POLLING_RELAY';
  close(): Promise<void>;
}

/**
 * Starts the NestJS + Fastify Cinema Core HTTP runtime (ADR-0036).
 * Fails closed in NODE_ENV=production unless public booking and ADR-0008 JWKS are enabled,
 * and blocks isolated polling outbox relay in production (ADR-0029 mandates Debezium/Kafka bridge).
 */
export async function startCinemaCoreHttpRuntime(
  options: StartCinemaCoreHttpRuntimeOptions
): Promise<StartedCinemaCoreHttpRuntime> {
  if (
    options.config.nodeEnv === 'production' &&
    (!options.config.coreBookingPublicEnabled ||
      options.config.coreAssertionVerificationMode !== 'JWKS')
  ) {
    throw new Error(
      'CLOSED_BY_ADR_0008_GATE: Public production Core booking routes require owner-approved CORE_BOOKING_PUBLIC_ENABLED=true and JWKS verification mode.'
    );
  }

  const outboxRelayMode =
    options.outboxRelayMode ??
    (options.config.nodeEnv === 'test' ? 'ISOLATED_POLLING_RELAY' : options.config.bookingOutboxRelayMode);

  if (options.config.nodeEnv === 'production' && outboxRelayMode === 'ISOLATED_POLLING_RELAY') {
    throw new Error(
      'CLOSED_BY_ADR_0029_GATE: Isolated polling outbox relay cannot run in production; wire Debezium/Kafka + BookingKafkaOutboxBridge instead.'
    );
  }

  const eventBus = new BookingSeatEventBus(options.redis);
  const kafkaBridge = new BookingKafkaOutboxBridge(eventBus);
  const pollingRelay =
    outboxRelayMode === 'ISOLATED_POLLING_RELAY'
      ? new BookingOutboxPollingRelay({
          pool: options.pool,
          bus: eventBus,
          pollIntervalMs: options.outboxPollIntervalMs ?? (options.config.nodeEnv === 'test' ? 40 : options.config.bookingOutboxPollIntervalMs),
        })
      : null;

  const seatRedis = options.redis?.duplicate({
    lazyConnect: true,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 100,
  });
  seatRedis?.on('error', () => undefined);
  const app = await NestFactory.create<NestFastifyApplication>(
    BookingModule.register({
      config: options.config,
      pool: options.pool,
      redis: options.redis,
      seatRedis,
      guard: options.guard,
      eventBus,
    }),
    new FastifyAdapter(options.https ? { logger: false, https: options.https } : { logger: false }),
    { logger: false }
  );

  const host = options.bindHost ?? options.config.coreBookingHttpHost;
  const port = options.port ?? options.config.coreBookingHttpPort;
  void seatRedis?.connect().catch(() => undefined);
  try {
    await app.listen(port, host);
  } catch (error) {
    seatRedis?.disconnect();
    await app.close();
    throw error;
  }
  pollingRelay?.start();

  const addr = app.getHttpServer().address() as AddressInfo | null;
  const boundPort = addr?.port ?? port;
  const protocol = options.https ? 'https' : 'http';
  const baseUrl = `${protocol}://${host}:${boundPort}`;

  return {
    baseUrl,
    config: options.config,
    pool: options.pool,
    eventBus,
    kafkaBridge,
    pollingRelay,
    outboxRelayMode,
    async close() {
      await pollingRelay?.stop();
      seatRedis?.disconnect();
      await app.close();
    },
  };
}
