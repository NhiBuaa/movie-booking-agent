import type http from 'node:http';
import { pathToFileURL } from 'node:url';
import Redis from 'ioredis';
import { createIdentityAuthService } from './auth.ts';
import { loadRegistrationBlocklist } from './blocklist.ts';
import { loadIdentityConfig, type IdentityConfig } from './config.ts';
import { createIdentityDb } from './db/client.ts';
import { createRedisLoginLimiter } from './login-limiter.ts';
import { createRegisterRateLimiter } from './register-limiter.ts';
import { createLogoutCurrentHandler } from './routes/logout-current.ts';
import { createRegisterCustomerHandler } from './routes/register-customer.ts';
import { createSessionTouchHandler } from './routes/session-touch.ts';
import { createIdentityHttpServer } from './server.ts';

export interface StartedIdentityRuntime {
  config: IdentityConfig;
  server: http.Server;
  baseUrl: string;
  close(): Promise<void>;
}

export async function startConfiguredIdentityRuntime(
  env: NodeJS.ProcessEnv = process.env,
  now?: () => Date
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

  const registerV1 = createRegisterCustomerHandler({
    config,
    pool,
    now,
    rateLimiter: registerRateLimiter,
    withHashConcurrencySlot: limiter.withHashConcurrencySlot,
  });

  const server = createIdentityHttpServer({
    config,
    handlers: {
      ...authService.handlers,
      registerV1,
    },
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.bindHost, () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Identity server did not bind to an expected TCP port.');
  }

  return {
    config,
    server,
    baseUrl: config.bindHost === '0.0.0.0' ? `http://127.0.0.1:${addr.port}` : `http://${config.bindHost}:${addr.port}`,
    async close() {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await Promise.allSettled([pool.end(), redis.quit()]);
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
