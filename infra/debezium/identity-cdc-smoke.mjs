import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const project = 'a02-cdc-smoke-' + randomUUID().slice(0, 8);
const tmp = mkdtempSync(join(tmpdir(), project + '-'));
const envFile = join(tmp, 'compose.env');
writeFileSync(envFile, '');

// Use synthetic credentials and dynamic host ports. The sender runs against loopback in its own container.
const composeSource = readFileSync(join(root, 'docker-compose.dev.yml'), 'utf8');
const projectVariables = new Set([...composeSource.matchAll(/(?<!\$)\$\{([A-Z_][A-Z_0-9]*)/g)]
  .map(([, name]) => name));
const dockerEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !projectVariables.has(name.toUpperCase()) && !name.toUpperCase().startsWith('COMPOSE_')));
const env = {
  ...dockerEnv,
  DEV_POSTGRES_PORT: '0',
  DEV_REDIS_PORT: '0',
  DEV_IDENTITY_PORT: '0',
  DEV_WEB_PORT: '0',
  DEV_MAILBOX_PORT: '0',
  DEV_NOTIFICATION_POSTGRES_PORT: '0',
  DEV_NOTIFICATION_PORT: '0',
  DEV_KAFKA_PORT: '0',
  DEV_DEBEZIUM_PORT: '0',
};

function compose(args, { stdin, capture = false } = {}) {
  const result = spawnSync('docker', [
    'compose', '-p', project, '--env-file', envFile, '-f', 'docker-compose.dev.yml', ...args,
  ], {
    cwd: root,
    env,
    input: stdin,
    encoding: 'utf8',
    stdio: [stdin === undefined ? 'ignore' : 'pipe', capture ? 'pipe' : 'inherit', 'inherit'],
    timeout: 240_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Compose step failed (' + args[0] + '): ' + result.status);
  return result.stdout?.trim() ?? '';
}

function sql(input) {
  return compose(['exec', '-T', 'postgres', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
    '-U', 'identity_dev', '-d', 'identity_dev_test'], { stdin: input, capture: true });
}

function insertPair(eventId, controlId) {
  const now = Date.now();
  const issuedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + 15 * 60_000).toISOString();
  return sql(`
    INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload) VALUES
      ('${eventId}', 'notification', '${eventId}', 'EMAIL_VERIFICATION_REQUESTED',
       jsonb_build_object('schemaVersion', 1, 'eventId', '${eventId}', 'claimId', '${eventId}',
         'purpose', 'EMAIL_VERIFICATION', 'emailVersion', 1,
         'issuedAt', '${issuedAt}', 'expiresAt', '${expiresAt}')),
      ('${controlId}', 'customer', '${controlId}', 'CUSTOMER_REGISTERED',
       jsonb_build_object('email', 'cdc-control@example.test'));
  `);
}

try {
  compose(['up', '-d', '--wait', '--wait-timeout', '120', 'postgres']);
  compose(['run', '--rm', '--no-deps', '-T', '--build', 'identity-migrate']);
  compose(['run', '--rm', '--no-deps', '-T', 'identity-cdc-provision']);
  // Provisioning is safe to rerun on a persistent database.
  compose(['run', '--rm', '--no-deps', '-T', 'identity-cdc-provision']);
  assert.equal(sql(`
    SELECT rolreplication AND rolcanlogin AND NOT rolsuper AND NOT rolcreatedb
      AND NOT rolcreaterole AND NOT rolbypassrls AND NOT rolinherit
      AND has_table_privilege(rolname, 'outbox_events', 'SELECT')
      AND NOT has_table_privilege(rolname, 'outbox_events', 'INSERT')
      AND NOT has_table_privilege(rolname, 'users', 'SELECT')
      AND NOT has_table_privilege(rolname, 'claim_check_payloads', 'SELECT')
      AND NOT has_table_privilege(rolname, 'password_recovery_claim_check_payloads', 'SELECT')
    FROM pg_roles WHERE rolname = 'identity_cdc';
  `), 't');

  const snapshotId = randomUUID();
  const walId = randomUUID();
  insertPair(snapshotId, randomUUID());
  compose(['up', '-d', '--wait', '--wait-timeout', '150', 'debezium-connect']);
  compose(['run', '--rm', '--no-deps', '-T', 'debezium-init']);
  const connector = JSON.parse(compose(['exec', '-T', 'debezium-connect', 'curl', '-fsS',
    'http://localhost:8083/connectors/identity-outbox-connector/config'], { capture: true }));
  assert.equal(connector['database.user'], 'identity_cdc');
  assert.equal(connector['database.password'], '${env:IDENTITY_CDC_PASSWORD}');

  const kafkaTool = '/opt/kafka/bin/kafka-console-consumer.sh';
  const topic = 'outbox.event.notification';
  function readEvents(count) {
    return compose(['exec', '-T', 'kafka', kafkaTool, '--bootstrap-server', 'kafka:9092',
      '--topic', topic, '--from-beginning', '--max-messages', String(count), '--timeout-ms', '45000'],
    { capture: true }).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  }
  assert.equal(readEvents(1)[0]?.eventId, snapshotId);
  sql(`
    UPDATE outbox_events SET retry_count = 1 WHERE id = '${snapshotId}';
    DELETE FROM outbox_events WHERE id = '${snapshotId}';
  `);
  insertPair(walId, randomUUID());
  const events = readEvents(2);
  assert.deepEqual(events.map((entry) => entry.eventId).sort(), [snapshotId, walId].sort());
  assert(events.every((entry) => Object.keys(entry).sort().join() ===
    'claimId,emailVersion,eventId,expiresAt,issuedAt,purpose,schemaVersion'));
  const topics = compose(['exec', '-T', 'kafka', '/opt/kafka/bin/kafka-topics.sh',
    '--bootstrap-server', 'kafka:9092', '--list'], { capture: true });
  assert(!topics.split(/\r?\n/).includes('outbox.event.customer'));
  console.log('Identity CDC role, snapshot and WAL scope verified.');

  compose(['up', '-d', '--wait', '--wait-timeout', '170', '--build', 'caddy', 'notification-db']);
  compose(['run', '--rm', '--no-deps', '-T', '--build', 'notification-service',
    'node', '--input-type=module'], { stdin: `
    import assert from 'node:assert/strict';
    import http from 'node:http';
    import { randomUUID } from 'node:crypto';
    import { setTimeout as delay } from 'node:timers/promises';
    import { startNotificationRuntime } from './src/runtime.ts';

    async function waitForWeb() {
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        try {
          const response = await fetch('http://caddy/api/movies', { signal: AbortSignal.timeout(3_000) });
          await response.body?.cancel();
          if (response.ok) return;
        } catch {
          // Caddy can be reachable before its Web upstream starts serving requests.
        }
        await delay(250);
      }
      throw new Error('Customer Web did not become ready through Caddy');
    }

    const email = 'cdc-delivery@example.test';
    let received;
    const delivered = new Promise((resolve) => { received = resolve; });
    const mock = http.createServer(async (request, response) => {
      const parts = [];
      for await (const part of request) parts.push(part);
      const matches = request.method === 'POST' && request.url === '/emails';
      if (!matches) { response.writeHead(404).end(); return; }
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: randomUUID() }));
      if (body.to?.includes(email)) received({ email: body.to[0], hasOtp: /[0-9]{6}/.test(body.text),
        idempotent: Boolean(request.headers['idempotency-key']) });
    });
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    let runtime;
    try {
      await waitForWeb();
      runtime = await startNotificationRuntime({
        ...process.env,
        RESEND_API_KEY: 're_local_cdc_mock',
        RESEND_FROM_EMAIL: 'Cinora Test <sender@example.test>',
        RESEND_BASE_URL: 'http://127.0.0.1:' + mock.address().port,
      });
      const headers = { origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' };
      const accepted = await fetch('http://caddy/api/auth/verification/request', {
        method: 'POST', headers, body: JSON.stringify({ email: 'unregistered-cdc@example.test' }),
        signal: AbortSignal.timeout(40_000),
      });
      assert.equal(accepted.status, 200);
      assert.equal(accepted.headers.getSetCookie().length, 0);
      const registration = await fetch('http://caddy/api/auth/register', {
        method: 'POST', headers,
        body: JSON.stringify({ email, fullName: 'CDC Test User', password: 'Long synthetic passphrase 04' }),
        signal: AbortSignal.timeout(20_000),
      });
      assert.equal(registration.status, 200);
      assert.deepEqual(await Promise.race([
        delivered,
        delay(45_000, undefined, { ref: false }).then(() => { throw new Error('No loopback delivery'); }),
      ]), { email, hasOtp: true, idempotent: true });
      console.log('A-01 → Identity WAL → Debezium → Kafka → Notification → loopback Resend verified.');
    } finally {
      await runtime?.close();
      await new Promise((resolve) => mock.close(resolve));
    }
  ` });

  // Phase 3 (PR-30-R01 & PR-30-R02 CDC proof): verify default fail-closed v2 writer emits 0 events,
  // and enabled writer routes OLD OTP, NEW OTP, and BR-33 CONFIRMED NOTICE through identity_outbox_pub +
  // Debezium EventRouter into Kafka topic `outbox.event.notification` (never `outbox.event.NOTIFICATION`).
  const pubFilter = sql(`
    SELECT COALESCE(rowfilter, '') FROM pg_publication_tables
     WHERE pubname = 'identity_outbox_pub' AND tablename = 'outbox_events'
  `);
  assert.match(pubFilter, /notification/);
  assert.equal(pubFilter.includes('NOTIFICATION'), false);

  const a04RunRaw = compose(['run', '--rm', '--no-deps', '-T',
    '-e', 'IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED=true',
    'identity-service', 'node', '--input-type=module'], {
    capture: true,
    stdin: `
      import assert from 'node:assert/strict';
      import { randomUUID } from 'node:crypto';
      import Redis from 'ioredis';
      import { createIdentityAuthService } from './src/auth.ts';
      import { loadIdentityConfig } from './src/config.ts';
      import { createIdentityDb } from './src/db/client.ts';
      import { createEmailChangeHandlers } from './src/email-change.ts';
      import { hashNewCustomerPassword } from './src/password-hash.ts';
      import { createRedisSecurityRateLimiter } from './src/security-rate-limiter.ts';
      import { unsealClaimCheckPayload } from './src/claim-check-internal.ts';
      import { createIdentityHttpServer } from './src/server.ts';

      const baseEnv = { ...process.env };
      delete baseEnv.IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED;
      const disabledCfg = loadIdentityConfig({ ...baseEnv, IDENTITY_PORT: '0', IDENTITY_BASE_URL: 'http://127.0.0.1:4010' });
      assert.equal(disabledCfg.emailChangeWriterV2Enabled, false);

      const enabledCfg = loadIdentityConfig({
        ...process.env,
        IDENTITY_PORT: '0',
        IDENTITY_BASE_URL: 'http://127.0.0.1:4010',
        IDENTITY_EMAIL_CHANGE_V2_WRITER_ENABLED: 'true',
      });
      const { pool } = createIdentityDb(enabledCfg.databaseUrl);
      const redis = new Redis(enabledCfg.redisUrl, { maxRetriesPerRequest: 2 });
      const limiter = createRedisSecurityRateLimiter({ redis, hmacSecret: enabledCfg.rateLimitHmacSecret });

      const userId = randomUUID();
      const password = 'CdcSmokeStrongPass#2026!';
      const pwHash = await hashNewCustomerPassword(password);
      const oldEmail = 'cdc-a04-old-' + userId.slice(0, 8) + '@example.test';
      const newEmail = 'cdc-a04-new-' + userId.slice(0, 8) + '@example.test';

      await pool.query(
        'INSERT INTO "users" ("id", "name", "email", "email_verified", "status") VALUES ($1, $2, $3, true, $4)',
        [userId, 'CDC A04 User', oldEmail, 'ACTIVE']
      );
      await pool.query(
        'INSERT INTO "accounts" ("id", "account_id", "provider_id", "user_id", "password_hash") VALUES ($1, $2, $3, $4, $5)',
        [randomUUID(), userId, 'credential', userId, pwHash]
      );
      await pool.query(
        'INSERT INTO "user_role_assignments" ("id", "user_id", "role_code", "cinema_id") VALUES ($1, $2, $3, NULL)',
        [randomUUID(), userId, 'CUSTOMER']
      );

      const authService = createIdentityAuthService({ config: enabledCfg, pool });
      const disabledHandlers = createEmailChangeHandlers({ config: disabledCfg, pool, rateLimiter: limiter });
      const enabledHandlers = createEmailChangeHandlers({ config: enabledCfg, pool, rateLimiter: limiter });

      const enabledSrv = createIdentityHttpServer({
        config: enabledCfg,
        handlers: {
          ...authService.handlers,
          emailChangeInitiate: enabledHandlers.initiate,
          emailChangeVerifyOtp: enabledHandlers.verifyOtp,
          emailChangeCommit: enabledHandlers.commit,
        },
      });
      await new Promise((r) => enabledSrv.listen(0, '127.0.0.1', r));
      const enabledPort = enabledSrv.address().port;

      const signInRes = await fetch('http://127.0.0.1:' + enabledPort + '/api/auth/sign-in/identifier', {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: oldEmail, password, rememberMe: false }),
      });
      assert.equal(signInRes.status, 200);
      const rawCookie = (signInRes.headers.getSetCookie().find((c) => c.startsWith('better-auth.session_token=')) ?? '').split(';')[0];
      assert(rawCookie.includes('better-auth.session_token='));
      const baseHeaders = { Origin: 'http://localhost:3000', Cookie: rawCookie, 'Content-Type': 'application/json' };

      const disabledSrv = createIdentityHttpServer({
        config: disabledCfg,
        handlers: { emailChangeInitiate: disabledHandlers.initiate },
      });
      await new Promise((r) => disabledSrv.listen(0, '127.0.0.1', r));
      const disabledPort = disabledSrv.address().port;
      const failClosedRes = await fetch('http://127.0.0.1:' + disabledPort + '/api/v1/identity/profile/email-change/initiate', {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({ currentPassword: password, newEmail }),
      });
      assert.equal(failClosedRes.status, 503);
      await new Promise((r) => disabledSrv.close(r));

      const initRes = await fetch('http://127.0.0.1:' + enabledPort + '/api/v1/identity/profile/email-change/initiate', {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({ currentPassword: password, newEmail }),
      });
      assert.equal(initRes.status, 200);
      const initJson = await initRes.json();
      const requestId = initJson.request.requestId;

      const claimsRes = await pool.query(
        'SELECT "claim_id", "purpose", "encrypted_payload" FROM "claim_check_payloads" WHERE "reference_id" = $1',
        [requestId]
      );
      const otps = {};
      for (const row of claimsRes.rows) {
        const unsealed = unsealClaimCheckPayload({
          encryptionKeySecret: enabledCfg.emailChangeClaimCheckEncryptionKey,
          claimId: row.claim_id,
          purpose: row.purpose,
          ciphertext: row.encrypted_payload,
        });
        assert(unsealed?.otp);
        otps[row.purpose === 'EMAIL_CHANGE_OLD' ? 'OLD' : 'NEW'] = unsealed.otp;
      }

      for (const side of ['OLD', 'NEW']) {
        const vRes = await fetch('http://127.0.0.1:' + enabledPort + '/api/v1/identity/profile/email-change/verify-otp', {
          method: 'POST',
          headers: baseHeaders,
          body: JSON.stringify({ requestId, side, otpCode: otps[side] }),
        });
        assert.equal(vRes.status, 200);
      }

      const commitRes = await fetch('http://127.0.0.1:' + enabledPort + '/api/v1/identity/profile/email-change/commit', {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({ requestId }),
      });
      assert.equal(commitRes.status, 200);

      await new Promise((r) => enabledSrv.close(r));
      await redis.quit();
      await pool.end();
      console.log('CDC_A04_RESULT:' + JSON.stringify({ requestId, oldEmail, newEmail }));
    `,
  });

  const a04Line = a04RunRaw.split(/\r?\n/).find((line) => line.startsWith('CDC_A04_RESULT:'));
  assert(a04Line, 'Expected CDC_A04_RESULT output from identity-service runner');
  const a04Result = JSON.parse(a04Line.slice('CDC_A04_RESULT:'.length));

  // Verify ALL 3 A-04 events + A-02 v1 regression arrive on Kafka topic outbox.event.notification via Debezium EventRouter
  const postEvents = readEvents(6);
  assert(postEvents.some((ev) => ev.schemaVersion === 1 && ev.purpose === 'EMAIL_VERIFICATION'));
  const routedA04 = postEvents.filter((ev) => ev.schemaVersion === 2 && ev.requestId === a04Result.requestId);
  assert.deepEqual(
    routedA04.map((ev) => ev.purpose).sort(),
    ['EMAIL_CHANGE_CONFIRMED_NOTICE', 'EMAIL_CHANGE_NEW', 'EMAIL_CHANGE_OLD']
  );
  for (const ev of routedA04) {
    const serialized = JSON.stringify(ev);
    assert.equal(serialized.includes(a04Result.oldEmail), false);
    assert.equal(serialized.includes(a04Result.newEmail), false);
  }
  const finalTopics = compose(['exec', '-T', 'kafka', '/opt/kafka/bin/kafka-topics.sh',
    '--bootstrap-server', 'kafka:9092', '--list'], { capture: true }).split(/\r?\n/);
  assert(finalTopics.includes('outbox.event.notification'));
  assert.equal(finalTopics.includes('outbox.event.NOTIFICATION'), false);
  console.log('A-04 OLD OTP, NEW OTP, and BR-33 CONFIRMED NOTICE routed cleanly via WAL -> Debezium EventRouter -> outbox.event.notification.');
} finally {
  try {
    compose(['down', '-v', '--remove-orphans', '--rmi', 'local']);
  } finally {
    unlinkSync(envFile);
    rmdirSync(tmp);
  }
}
