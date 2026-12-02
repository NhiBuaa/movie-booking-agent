import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import Redis from 'ioredis';
import pg from 'pg';
import { GenericContainer, Network, type StartedNetwork, type StartedTestContainer, Wait } from 'testcontainers';

export function assertSafeEphemeralTestDbUrl(databaseUrl: string): void {
  const parsed = new URL(databaseUrl);
  const dbName = parsed.pathname.replace(/^\/+/, '').toLowerCase();
  if (!dbName || (!dbName.includes('test') && !dbName.includes('ephemeral'))) {
    throw new Error(`Refusing non-test database URL target "${dbName}".`);
  }
}

export interface StartedPostgresDatabase {
  container: StartedPostgreSqlContainer;
  databaseUrl: string;
  pool: pg.Pool;
}

export interface StartedTestcontainersStack {
  network: StartedNetwork | null;
  identityPg: StartedPostgresDatabase;
  notificationPg: StartedPostgresDatabase;
  cinemaCorePg: StartedPostgresDatabase;
  redisContainer: StartedRedisContainer;
  redisUrl: string;
  redis: Redis;
  kafkaContainer: StartedTestContainer | null;
  kafkaBootstrap: string | null;
  debeziumContainer: StartedTestContainer | null;
  debeziumUrl: string | null;
  cleanup: () => Promise<void>;
}

export interface StartTestcontainersStackOptions {
  withNotificationDb?: boolean;
  withCinemaCoreDb?: boolean;
  withKafkaDebezium?: boolean;
  logicalReplication?: boolean;
  networkAliasIdentityPg?: string;
}

async function startPostgres(
  dbName: string,
  user: string,
  pass: string,
  options: { logical?: boolean; network?: StartedNetwork; alias?: string } = {}
): Promise<StartedPostgresDatabase> {
  let builder = new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase(dbName)
    .withUsername(user)
    .withPassword(pass);

  if (options.logical) {
    builder = builder.withCommand([
      'postgres',
      '-c',
      'wal_level=logical',
      '-c',
      'max_replication_slots=8',
      '-c',
      'max_wal_senders=8',
    ]);
  }
  if (options.network) {
    builder = builder.withNetwork(options.network);
    if (options.alias) {
      builder = builder.withNetworkAliases(options.alias);
    }
  }

  const container = await builder.start();
  const databaseUrl = container.getConnectionUri();
  assertSafeEphemeralTestDbUrl(databaseUrl);
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 12 });
  return { container, databaseUrl, pool };
}

/**
 * Starts completely isolated Testcontainers infrastructure (ADR-0021: no 3rd Docker Compose file).
 * Supports PostgreSQL with `wal_level=logical`, Redis, Kafka KRaft, and Debezium Connect.
 */
export async function startIsolatedPasswordRecoveryStack(
  options: StartTestcontainersStackOptions = {}
): Promise<StartedTestcontainersStack> {
  const needsNetwork = Boolean(options.withKafkaDebezium);
  const network = needsNetwork ? await new Network().start() : null;

  const identityPg = await startPostgres('identity_test', 'identity_test_user', 'identity_test_pass', {
    logical: options.logicalReplication !== false,
    network: network ?? undefined,
    alias: options.networkAliasIdentityPg ?? 'identity-postgres',
  });

  const [notificationPg, cinemaCorePg, redisContainer] = await Promise.all([
    options.withNotificationDb !== false
      ? startPostgres('notification_test', 'notification_test_user', 'notification_test_pass')
      : Promise.resolve(identityPg),
    options.withCinemaCoreDb !== false
      ? startPostgres('cinema_core_test', 'core_test_user', 'core_test_pass')
      : Promise.resolve(identityPg),
    new RedisContainer('redis:7-alpine').start(),
  ]);

  const redisUrl = redisContainer.getConnectionUrl();
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });

  let kafkaContainer: StartedTestContainer | null = null;
  let kafkaBootstrap: string | null = null;
  let debeziumContainer: StartedTestContainer | null = null;
  let debeziumUrl: string | null = null;

  if (options.withKafkaDebezium && network) {
    kafkaContainer = await new GenericContainer('apache/kafka:3.9.0')
      .withNetwork(network)
      .withNetworkAliases('kafka')
      .withExposedPorts(9092)
      .withEnvironment({
        KAFKA_NODE_ID: '1',
        KAFKA_PROCESS_ROLES: 'broker,controller',
        KAFKA_LISTENERS: 'PLAINTEXT://0.0.0.0:9092,CONTROLLER://0.0.0.0:9093,EXTERNAL://0.0.0.0:9094',
        KAFKA_ADVERTISED_LISTENERS: 'PLAINTEXT://kafka:9092,EXTERNAL://127.0.0.1:9094',
        KAFKA_CONTROLLER_LISTENER_NAMES: 'CONTROLLER',
        KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT,EXTERNAL:PLAINTEXT',
        KAFKA_CONTROLLER_QUORUM_VOTERS: '1@kafka:9093',
        KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: '1',
        KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: '1',
        KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: '1',
        KAFKA_AUTO_CREATE_TOPICS_ENABLE: 'true',
      })
      .withWaitStrategy(Wait.forLogMessage(/Kafka Server started/))
      .start();

    kafkaBootstrap = `kafka:9092`;

    debeziumContainer = await new GenericContainer('quay.io/debezium/connect:2.7')
      .withNetwork(network)
      .withNetworkAliases('debezium')
      .withExposedPorts(8083)
      .withEnvironment({
        BOOTSTRAP_SERVERS: 'kafka:9092',
        GROUP_ID: '1',
        CONFIG_STORAGE_TOPIC: 'connect_configs',
        OFFSET_STORAGE_TOPIC: 'connect_offsets',
        STATUS_STORAGE_TOPIC: 'connect_statuses',
      })
      .withWaitStrategy(Wait.forHttp('/connectors', 8083))
      .start();

    debeziumUrl = `http://${debeziumContainer.getHost()}:${debeziumContainer.getMappedPort(8083)}`;
  }

  return {
    network,
    identityPg,
    notificationPg,
    cinemaCorePg,
    redisContainer,
    redisUrl,
    redis,
    kafkaContainer,
    kafkaBootstrap,
    debeziumContainer,
    debeziumUrl,
    async cleanup() {
      const cleanupTasks: Array<Promise<unknown>> = [
        redis.quit(),
        identityPg.pool.end(),
      ];
      if (notificationPg !== identityPg) cleanupTasks.push(notificationPg.pool.end());
      if (cinemaCorePg !== identityPg) cleanupTasks.push(cinemaCorePg.pool.end());
      await Promise.allSettled(cleanupTasks);

      const containerStops: Array<Promise<unknown>> = [
        redisContainer.stop(),
        identityPg.container.stop(),
      ];
      if (debeziumContainer) containerStops.push(debeziumContainer.stop());
      if (kafkaContainer) containerStops.push(kafkaContainer.stop());
      if (notificationPg !== identityPg) containerStops.push(notificationPg.container.stop());
      if (cinemaCorePg !== identityPg) containerStops.push(cinemaCorePg.container.stop());
      await Promise.allSettled(containerStops);
      if (network) await network.stop().catch(() => undefined);
    },
  };
}
