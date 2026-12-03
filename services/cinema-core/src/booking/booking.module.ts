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
  BookingOutboxKafkaConsumer,
  BookingOutboxPollingRelay,
  BookingSeatEventBus,
  type BookingKafkaConsumerFactory,
} from './seat-events.ts';

/**
 * Fails closed whenever configuration requests a verification mode not backed by an actual
 * implemented verifier (PR-38-R09: HS256-only verifier cannot satisfy ADR-0008 JWKS), or when
 * production attempts to expose public Booking without ADR-0008 verification capability.
 */
export function assertBookingAdr0008Gate(params: {
  config: CinemaCoreConfig;
  guard: SessionFreshnessGuard;
}): void {
  const requestedMode = params.config.coreAssertionVerificationMode;
  const verifierSupportsRequested =
    typeof params.guard.supportsVerificationMode === 'function'
      ? params.guard.supportsVerificationMode(requestedMode)
      : requestedMode === 'HS256_TEST_ONLY';

  if (!verifierSupportsRequested) {
    throw new Error(
      `CLOSED_BY_ADR_0008_GATE: CORE_ASSERTION_VERIFICATION_MODE=${requestedMode} requires an asymmetric ADR-0008 JWKS verifier, but SessionFreshnessGuard only implements ${params.guard.implementedVerifierMode ?? 'HS256_TEST_ONLY'}.`
    );
  }

  if (
    params.config.nodeEnv === 'production' &&
    (!params.config.coreBookingPublicEnabled || requestedMode !== 'JWKS')
  ) {
    throw new Error(
      'CLOSED_BY_ADR_0008_GATE: Public production Core booking routes require owner-approved CORE_BOOKING_PUBLIC_ENABLED=true and an authorized ADR-0008 JWKS verifier.'
    );
  }
}

@Module({})
export class BookingModule {
  static register(deps: BookingRuntimeDeps): DynamicModule {
    assertBookingAdr0008Gate({ config: deps.config, guard: deps.guard });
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
  outboxKafkaConsumerFactory?: BookingKafkaConsumerFactory;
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
  kafkaConsumer: BookingOutboxKafkaConsumer | null;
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
  assertBookingAdr0008Gate({ config: options.config, guard: options.guard });

  const outboxRelayMode =
    options.outboxRelayMode ??
    (options.config.nodeEnv === 'test' ? 'ISOLATED_POLLING_RELAY' : options.config.bookingOutboxRelayMode);

  if (options.config.nodeEnv === 'production' && outboxRelayMode === 'ISOLATED_POLLING_RELAY') {
    throw new Error(
      'CLOSED_BY_ADR_0029_GATE: Isolated polling outbox relay cannot run in production; wire Debezium/Kafka + BookingKafkaOutboxBridge instead.'
    );
  }

  const kafkaBrokers = options.config.kafkaBrokers ?? [];
  if (
    options.config.nodeEnv === 'production' &&
    outboxRelayMode === 'DEBEZIUM_KAFKA' &&
    kafkaBrokers.length === 0 &&
    !options.outboxKafkaConsumerFactory
  ) {
    throw new Error(
      'CLOSED_BY_ADR_0029_GATE: DEBEZIUM_KAFKA outbox relay requires KAFKA_BROKERS to run BookingOutboxKafkaConsumer in production.'
    );
  }

  const eventBus = new BookingSeatEventBus(options.redis);
  const kafkaBridge = new BookingKafkaOutboxBridge(eventBus);
  const kafkaConsumer =
    outboxRelayMode === 'DEBEZIUM_KAFKA' &&
    (kafkaBrokers.length > 0 || Boolean(options.outboxKafkaConsumerFactory))
      ? new BookingOutboxKafkaConsumer({
          bridge: kafkaBridge,
          brokers: kafkaBrokers,
          topic: options.config.bookingOutboxKafkaTopic,
          groupId: options.config.bookingOutboxKafkaGroupId,
          clientId: options.config.bookingOutboxKafkaClientId,
          consumerFactory: options.outboxKafkaConsumerFactory,
        })
      : null;
  const pollingRelay =
    outboxRelayMode === 'ISOLATED_POLLING_RELAY'
      ? new BookingOutboxPollingRelay({
          pool: options.pool,
          bus: eventBus,
          pollIntervalMs: options.outboxPollIntervalMs ?? (options.config.nodeEnv === 'test' ? 40 : options.config.bookingOutboxPollIntervalMs),
        })
      : null;

  const app = await NestFactory.create<NestFastifyApplication>(
    BookingModule.register({
      config: options.config,
      pool: options.pool,
      redis: options.redis,
      guard: options.guard,
      eventBus,
    }),
    new FastifyAdapter(options.https ? { logger: false, https: options.https } : { logger: false }),
    { logger: false }
  );

  const host = options.bindHost ?? options.config.coreBookingHttpHost;
  const port = options.port ?? options.config.coreBookingHttpPort;
  await app.listen(port, host);
  try {
    await kafkaConsumer?.start();
    pollingRelay?.start();
  } catch (err) {
    await pollingRelay?.stop().catch(() => undefined);
    await kafkaConsumer?.stop().catch(() => undefined);
    await app.close().catch(() => undefined);
    throw err;
  }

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
    kafkaConsumer,
    pollingRelay,
    outboxRelayMode,
    async close() {
      await kafkaConsumer?.stop();
      await pollingRelay?.stop();
      await app.close();
    },
  };
}
