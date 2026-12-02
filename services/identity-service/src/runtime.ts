import type http from 'node:http';
import type https from 'node:https';
import { pathToFileURL } from 'node:url';
import Redis from 'ioredis';
import pg from 'pg';
import {
  createHttpAuditCollectorTransport,
  startAuditMaintenanceLoop,
  type AuditCollectorTransport,
} from './audit-relay.ts';
import {
  createClaimCheckInternalHandlers,
  createComposedClaimCheckConsumeHandler,
} from './claim-check-internal.ts';
import { createIdentityAuthService } from './auth.ts';
import { loadRegistrationBlocklist } from './blocklist.ts';
import { loadIdentityConfig, type IdentityConfig } from './config.ts';
import { createIdentityDb } from './db/client.ts';
import { createEmailChangeHandlers } from './email-change.ts';
import { createRedisLoginLimiter } from './login-limiter.ts';
import { createPasswordBlocklistService } from './password-blocklist.ts';
import { createPasswordChangeHandler } from './password-change.ts';
import { createProfileAccountHandlers } from './profile-account.ts';
import { createRegisterRateLimiter } from './register-limiter.ts';
import { createEmailVerificationHandlers, createPublicVerificationIssuer } from './routes/email-verification.ts';
import { createLogoutCurrentHandler } from './routes/logout-current.ts';
import { createRegisterCustomerHandler } from './routes/register-customer.ts';
import {
  createRevocationsInternalHandlers,
  startRevocationHeartbeatLoop,
} from './routes/revocations-internal.ts';
import { createSessionTouchHandler } from './routes/session-touch.ts';
import { createVerifyMfaHandler } from './routes/verify-mfa.ts';
import { createRedisSecurityRateLimiter } from './security-rate-limiter.ts';
import { createIdentityHttpServer } from './server.ts';
import { createVerificationLimiter } from './verification-limiter.ts';
import { startPublicVerificationRequestWorker } from './verification-request-intake.ts';

export interface IdentityRuntimeLoopOptions {
  auditTransport?: AuditCollectorTransport;
  maintenanceIntervalMs?: number;
  heartbeatIntervalMs?: number;
  minLoopIntervalMs?: number;
  onLog?: (entry: Record<string, unknown>) => void;
}

export interface StartedIdentityRuntime {
  config: IdentityConfig;
  server: http.Server | https.Server;
  baseUrl: string;
  close(): Promise<void>;
}

export async function startConfiguredIdentityRuntime(
  env: NodeJS.ProcessEnv = process.env,
  now?: () => Date,
  options?: IdentityRuntimeLoopOptions
): Promise<StartedIdentityRuntime> {
  const config = loadIdentityConfig(env);
  // Fail-secure startup check for PWD-004 registration password blocklist dataset
  await loadRegistrationBlocklist();
  const { pool } = createIdentityDb(config.databaseUrl);
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });

  const limiter = createRedisLoginLimiter({
    redis,
    hmacSecret: config.rateLimitHmacSecret,
    maxConcurrency: config.argon2MaxConcurrency,
  });
  const registerRateLimiter = createRegisterRateLimiter({
    redis,
    hmacSecret: config.rateLimitHmacSecret,
  });

  const authService = createIdentityAuthService({
    config,
    pool,
    now,
    limiter,
    customRoutes: {
      sessionTouch: createSessionTouchHandler({ config, pool, now }),
      logoutCurrent: createLogoutCurrentHandler({ config, pool, now }),
    },
  });

  const securityRateLimiter = createRedisSecurityRateLimiter({
    redis,
    hmacSecret: config.rateLimitHmacSecret,
  });
  const blocklistService = createPasswordBlocklistService();
  const profileAccount = createProfileAccountHandlers({
    config,
    pool,
    rateLimiter: securityRateLimiter,
    now,
  });
  const verifyMfa = createVerifyMfaHandler({ config, pool, now });
  const profilePassword = createPasswordChangeHandler({
    config,
    pool,
    rateLimiter: securityRateLimiter,
    blocklist: blocklistService,
    now,
  });
  const revocationsInternal = createRevocationsInternalHandlers({ pool, now });
  const claimCheckInternal = createClaimCheckInternalHandlers({ config, pool, now });
  const emailChange = createEmailChangeHandlers({
    config,
    pool,
    rateLimiter: securityRateLimiter,
    now,
  });

  const verificationLimiter = createVerificationLimiter({
    redis,
    hmacSecret: config.rateLimitHmacSecret,
    strictRedis: config.strictVerificationLimiter,
  });

  const registerV1 = createRegisterCustomerHandler({
    config,
    pool,
    now,
    rateLimiter: registerRateLimiter,
    verificationLimiter,
    withHashConcurrencySlot: limiter.withHashConcurrencySlot,
  });

  const verificationHandlers = createEmailVerificationHandlers({
    config,
    pool,
    rateLimiter: verificationLimiter,
    now,
  });

  const composedClaimCheckConsume = createComposedClaimCheckConsumeHandler({
    pool,
    a02Consume: verificationHandlers.internalClaimCheckConsume,
    a04Consume: claimCheckInternal.consume,
  });

  const server = createIdentityHttpServer({
    config,
    handlers: {
      ...authService.handlers,
      registerV1,
      ...verificationHandlers,
      verifyMfa,
      profileGet: profileAccount.profileGet,
      profilePatch: profileAccount.profilePatch,
      profilePassword,
      emailChangeCurrent: emailChange.current,
      emailChangeInitiate: emailChange.initiate,
      emailChangeVerifyOtp: emailChange.verifyOtp,
      emailChangeCancel: emailChange.cancel,
      emailChangeCommit: emailChange.commit,
      claimCheckConsume: composedClaimCheckConsume,
      claimCheckAuthorizeSend: claimCheckInternal.authorizeSend,
      claimCheckRelease: claimCheckInternal.release,
      claimCheckTurnOutcome: claimCheckInternal.turnOutcome,
      revocationsWatermark: revocationsInternal.watermark,
      revocationsSince: revocationsInternal.since,
      revocationsAck: revocationsInternal.ack,
    },
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.bindHost, () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Identity server did not bind to an expected TCP port.');
  }

  const emitLog =
    options?.onLog ??
    ((entry: Record<string, unknown>) => {
      if (!config.isTestMode && entry.outcome === 'error') {
        console.error(JSON.stringify(entry));
      }
    });

  const auditTransport =
    options?.auditTransport ??
    (config.auditCollectorUrl ? createHttpAuditCollectorTransport(config.auditCollectorUrl) : undefined);

  const maintenanceLoop = startAuditMaintenanceLoop({
    pool,
    transport: auditTransport,
    a04OtpHardDeleteGraceMs: config.claimCheckRetentionAfterExpiryMinutes * 60_000,
    intervalMs: options?.maintenanceIntervalMs,
    minIntervalMs: options?.minLoopIntervalMs,
    now,
    onLog: emitLog,
  });

  const heartbeatLoop = startRevocationHeartbeatLoop({
    pool,
    intervalMs: options?.heartbeatIntervalMs,
    minIntervalMs: options?.minLoopIntervalMs,
    now,
    onLog: emitLog,
  });

  const publicRequestWorkerPool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: 1,
    connectionTimeoutMillis: 3_000,
  });
  const logPublicRequestWorkerFailure = (code: string) => {
    emitLog({ component: 'public-verification-worker', outcome: 'error', code });
  };
  publicRequestWorkerPool.on('error', () => logPublicRequestWorkerFailure('WORKER_DB_ERROR'));
  const publicRequestWorker = startPublicVerificationRequestWorker({
    pool: publicRequestWorkerPool,
    encryptionKey: config.claimCheckEncryptionKey,
    now,
    issue: createPublicVerificationIssuer({ config, now }),
    onFailure: logPublicRequestWorkerFailure,
  });
  const scheme = config.tlsCertPem && config.tlsKeyPem ? 'https' : 'http';

  return {
    config,
    server,
    baseUrl:
      config.bindHost === '0.0.0.0'
        ? `${scheme}://127.0.0.1:${addr.port}`
        : `${scheme}://${config.bindHost}:${addr.port}`,
    async close() {
      await Promise.allSettled([maintenanceLoop.stop(), heartbeatLoop.stop(), publicRequestWorker.stop()]);
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await Promise.allSettled([pool.end(), publicRequestWorkerPool.end(), redis.quit()]);
    },
  };
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  try {
    const runtime = await startConfiguredIdentityRuntime();
    console.info(JSON.stringify({ component: 'identity-service', step: 'startup', baseUrl: runtime.baseUrl }));
  } catch (err) {
    console.error(
      JSON.stringify({
        component: 'identity-service',
        step: 'startup',
        outcome: 'error',
        code: err instanceof Error ? err.name : 'STARTUP_FAILED',
      })
    );
    process.exit(1);
  }
}
