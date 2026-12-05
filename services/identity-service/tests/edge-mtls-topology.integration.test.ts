import net from 'node:net';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHttpsMtlsFetch } from '@platform/contracts/server/mtls-transport';
import { generateMtlsBundleInMemory } from '@platform/contracts/server/local-mtls-pki';
import { startEdgeProxyServer } from '../../../services/edge-signer/src/proxy-server.ts';
import { createRegisterBffHandler } from '../../../apps/customer-web/src/server/register-bff.ts';
import { createAuthFacadeHandler } from '../../../apps/customer-web/src/server/identity-client.ts';
import { forwardRecoveryBffRequest } from '../../../apps/customer-web/src/app/api/auth/forgot-password/_shared.ts';
import { IdentityIntakeProcessor } from '../src/application/identity-intake.processor.ts';
import { hashPasswordPwd2Nfc } from '../src/password-hash.ts';
import { startConfiguredIdentityRuntime, type StartedIdentityRuntime } from '../src/runtime.ts';
import { generateUUIDv7 } from '../src/utils/uuid.ts';
import { startIsolatedIdentityEnvironment, type IsolatedIdentityEnv } from './helpers/environment.ts';

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address() as AddressInfo;
      s.close(() => resolve(addr.port));
    });
  });
}

describe('VG-02 / PR-25-R02 / PR-25-R03 / PR-25-R06 — Real Topology: Edge Signer -> Web BFF -> HTTPS+mTLS Identity -> PG/Redis', () => {
  const EDGE_SECRET = 'topology_edge_proxy_hmac_secret_32_characters_ok';
  const WEB_BFF_KEY = 'topology_web_bff_service_key_32_characters_ok';
  const NOTIF_KEY = 'topology_notification_service_key_32_chars_ok';
  const VERIFICATION_CLAIM_KEY = 'topology_verification_claim_service_key_32_chars_ok';
  const WEB_ORIGIN = 'https://cinora.vn';
  const pki = generateMtlsBundleInMemory();

  let isolatedEnv: IsolatedIdentityEnv;
  let identityRuntime: StartedIdentityRuntime;
  let bffServer: http.Server;
  let bffPort = 0;
  let edgeProxy: Awaited<ReturnType<typeof startEdgeProxyServer>>;

  let prevEdgeReq: string | undefined;
  let prevEdgeSecret: string | undefined;
  let prevBffKey: string | undefined;
  let prevInternalKey: string | undefined;
  let prevIdentityUrl: string | undefined;
  let prevIdentityInternalUrl: string | undefined;
  let prevWebOrigins: string | undefined;

  beforeAll(async () => {
    isolatedEnv = await startIsolatedIdentityEnvironment({ migrate: true });
    const identityPort = await allocateFreePort();

    identityRuntime = await startConfiguredIdentityRuntime({
      NODE_ENV: 'production',
      IDENTITY_TEST_MODE: 'false',
      IDENTITY_BIND_HOST: '127.0.0.1',
      IDENTITY_PORT: String(identityPort),
      IDENTITY_TRUST_PROXY: 'false',
      IDENTITY_BASE_URL: WEB_ORIGIN,
      IDENTITY_DATABASE_URL: isolatedEnv.databaseUrl,
      IDENTITY_REDIS_URL: isolatedEnv.redisUrl,
      BETTER_AUTH_SECRET: 'topology_better_auth_secret_32_characters_ok',
      IDENTITY_RATE_LIMIT_HMAC_SECRET: 'topology_rate_limit_hmac_secret_32_chars_ok',
      OTP_HMAC_SECRET: 'topology_verification_otp_secret_32_chars_ok',
      IDENTITY_EMAIL_QUOTA_HMAC_KEY: 'topology_email_quota_hmac_secret_32_chars_ok',
      IDENTITY_MFA_RECOVERY_HMAC_KEY: 'topology_mfa_recovery_hmac_secret_32_char_ok',
      CLAIM_CHECK_ENCRYPTION_KEY: 'topology_verification_claim_cipher_secret_32_chars_ok',
      CLAIM_CHECK_SERVICE_KEY: VERIFICATION_CLAIM_KEY,
      IDENTITY_TRUSTED_WEB_ORIGINS: WEB_ORIGIN,
      IDENTITY_TRUSTED_NATIVE_SCHEMES: 'cinora-customer://',
      PASSWORD_RECOVERY_OTP_HMAC_KEYS: 'otp-k1:topology_otp_hmac_secret_v1_32_characters_ok',
      PASSWORD_RECOVERY_OTP_ACTIVE_KEY_ID: 'otp-k1',
      CLAIM_CHECK_ENCRYPTION_KEYS: 'cc-v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      CLAIM_CHECK_ACTIVE_KEY_VERSION: 'cc-v1',
      IDENTITY_EMAIL_HMAC_KEY: 'topology_email_hmac_secret_32_characters_ok',
      IDENTITY_GRANT_HMAC_KEY: 'topology_grant_hmac_secret_32_characters_ok',
      EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
      INTERNAL_SERVICE_KEY: WEB_BFF_KEY,
      INTERNAL_SERVICE_KEYS: `web-bff:${WEB_BFF_KEY},notification-service:${NOTIF_KEY}`,
      INTERNAL_NETWORK_CIDRS: '127.0.0.1/32,::1/128',
      IDENTITY_REQUIRE_MTLS: 'true',
      IDENTITY_TLS_CERT_PEM: pki['identity-service'].certPem,
      IDENTITY_TLS_KEY_PEM: pki['identity-service'].keyPem,
      IDENTITY_TLS_CA_PEM: pki.ca.certPem,
      CORE_ASSERTION_SIGNING_SECRET: 'topology_core_assertion_secret_32_chars_ok',
      ARGON2_PARALLELISM: '1',
    });

    expect(identityRuntime.baseUrl.startsWith('https://127.0.0.1:')).toBe(true);

    prevEdgeReq = process.env.EDGE_SIGNER_REQUIRED;
    prevEdgeSecret = process.env.EDGE_PROXY_HMAC_SECRET;
    prevBffKey = process.env.WEB_BFF_INTERNAL_SERVICE_KEY;
    prevInternalKey = process.env.INTERNAL_SERVICE_KEY;
    prevIdentityUrl = process.env.IDENTITY_SERVICE_URL;
    prevIdentityInternalUrl = process.env.IDENTITY_INTERNAL_BASE_URL;
    prevWebOrigins = process.env.WEB_ALLOWED_ORIGINS;

    process.env.EDGE_SIGNER_REQUIRED = 'true';
    process.env.EDGE_PROXY_HMAC_SECRET = EDGE_SECRET;
    process.env.WEB_BFF_INTERNAL_SERVICE_KEY = WEB_BFF_KEY;
    process.env.INTERNAL_SERVICE_KEY = WEB_BFF_KEY;
    process.env.IDENTITY_SERVICE_URL = identityRuntime.baseUrl;
    process.env.IDENTITY_INTERNAL_BASE_URL = identityRuntime.baseUrl;
    process.env.WEB_ALLOWED_ORIGINS = WEB_ORIGIN;

    const webBffTls = {
      cert: pki['web-bff'].certPem,
      key: pki['web-bff'].keyPem,
      ca: pki.ca.certPem,
    };

    const registerHandler = createRegisterBffHandler({
      identityBaseUrl: identityRuntime.baseUrl,
      trustedWebOrigins: [WEB_ORIGIN],
      internalServiceKey: WEB_BFF_KEY,
      tls: webBffTls,
    });
    const authFacadeHandler = createAuthFacadeHandler({
      identityBaseUrl: identityRuntime.baseUrl,
      trustedWebOrigins: [WEB_ORIGIN],
      internalServiceKey: WEB_BFF_KEY,
      tls: webBffTls,
    });

    const recoveryEnv: Record<string, string | undefined> = {
      NODE_ENV: 'production',
      EDGE_SIGNER_REQUIRED: 'true',
      EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
      WEB_BFF_INTERNAL_SERVICE_KEY: WEB_BFF_KEY,
      IDENTITY_INTERNAL_BASE_URL: identityRuntime.baseUrl,
      IDENTITY_MTLS_REQUIRED: 'true',
      WEB_ALLOWED_ORIGINS: WEB_ORIGIN,
    };

    bffServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const pathnameOnly = new URL(req.url ?? '/', WEB_ORIGIN).pathname;
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else {
            headers.set(k, v);
          }
        }
        const webReq = new Request(`${WEB_ORIGIN}${req.url ?? '/'}`, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
        });

        let outRes: Response;
        if (pathnameOnly === '/api/auth/register') {
          outRes = await registerHandler(webReq);
        } else if (pathnameOnly.startsWith('/api/auth/forgot-password/')) {
          const nextReq = new NextRequest(`${WEB_ORIGIN}${req.url ?? '/'}`, {
            method: req.method,
            headers,
            body: Buffer.concat(chunks),
          });
          if (pathnameOnly.endsWith('/request')) {
            outRes = await forwardRecoveryBffRequest({
              request: nextReq,
              identityPath: '/api/v1/identity/password-recovery/request',
              dispatchKind: 'accepted',
              env: recoveryEnv,
              trustedWebOrigins: [WEB_ORIGIN],
              tls: webBffTls,
            });
          } else if (pathnameOnly.endsWith('/resend')) {
            outRes = await forwardRecoveryBffRequest({
              request: nextReq,
              identityPath: '/api/v1/identity/password-recovery/resend',
              dispatchKind: 'accepted',
              env: recoveryEnv,
              trustedWebOrigins: [WEB_ORIGIN],
              tls: webBffTls,
            });
          } else if (pathnameOnly.endsWith('/verify-otp')) {
            outRes = await forwardRecoveryBffRequest({
              request: nextReq,
              identityPath: '/api/v1/identity/password-recovery/verify-otp',
              dispatchKind: 'verifyOtp',
              env: recoveryEnv,
              trustedWebOrigins: [WEB_ORIGIN],
              tls: webBffTls,
            });
          } else if (pathnameOnly.endsWith('/confirm')) {
            outRes = await forwardRecoveryBffRequest({
              request: nextReq,
              identityPath: '/api/v1/identity/password-recovery/confirm',
              dispatchKind: 'confirm',
              forwardCookieAndAuth: true,
              env: recoveryEnv,
              trustedWebOrigins: [WEB_ORIGIN],
              tls: webBffTls,
            });
          } else {
            res.writeHead(404).end();
            return;
          }
        } else if (pathnameOnly.startsWith('/api/auth/')) {
          const segments = pathnameOnly.slice('/api/auth/'.length).split('/').filter(Boolean);
          outRes = await authFacadeHandler(webReq, segments);
        } else {
          res.writeHead(404).end();
          return;
        }

        const outHeaders: http.OutgoingHttpHeaders = {};
        outRes.headers.forEach((v, k) => {
          if (k.toLowerCase() !== 'set-cookie') outHeaders[k] = v;
        });
        const setCookies = typeof outRes.headers.getSetCookie === 'function' ? outRes.headers.getSetCookie() : [];
        if (setCookies.length > 0) {
          outHeaders['set-cookie'] = setCookies;
        }
        res.writeHead(outRes.status, outHeaders);
        res.end(Buffer.from(await outRes.arrayBuffer()));
      });
    });

    await new Promise<void>((resolve) => bffServer.listen(0, '127.0.0.1', resolve));
    bffPort = (bffServer.address() as AddressInfo).port;

    edgeProxy = await startEdgeProxyServer({
      NODE_ENV: 'production',
      EDGE_SIGNER_PORT: '0',
      EDGE_SIGNER_BIND_HOST: '127.0.0.1',
      EDGE_SIGNER_UPSTREAM_URL: `http://127.0.0.1:${bffPort}`,
      EDGE_SIGNER_TRUST_CADDY_HEADER: 'true',
      EDGE_SIGNER_ALLOWED_PEER_CIDRS: '127.0.0.1/32',
      EDGE_PROXY_HMAC_SECRET: EDGE_SECRET,
    });
  }, 90_000);

  afterAll(async () => {
    if (prevEdgeReq === undefined) delete process.env.EDGE_SIGNER_REQUIRED;
    else process.env.EDGE_SIGNER_REQUIRED = prevEdgeReq;
    if (prevEdgeSecret === undefined) delete process.env.EDGE_PROXY_HMAC_SECRET;
    else process.env.EDGE_PROXY_HMAC_SECRET = prevEdgeSecret;
    if (prevBffKey === undefined) delete process.env.WEB_BFF_INTERNAL_SERVICE_KEY;
    else process.env.WEB_BFF_INTERNAL_SERVICE_KEY = prevBffKey;
    if (prevInternalKey === undefined) delete process.env.INTERNAL_SERVICE_KEY;
    else process.env.INTERNAL_SERVICE_KEY = prevInternalKey;
    if (prevIdentityUrl === undefined) delete process.env.IDENTITY_SERVICE_URL;
    else process.env.IDENTITY_SERVICE_URL = prevIdentityUrl;
    if (prevIdentityInternalUrl === undefined) delete process.env.IDENTITY_INTERNAL_BASE_URL;
    else process.env.IDENTITY_INTERNAL_BASE_URL = prevIdentityInternalUrl;
    if (prevWebOrigins === undefined) delete process.env.WEB_ALLOWED_ORIGINS;
    else process.env.WEB_ALLOWED_ORIGINS = prevWebOrigins;

    await edgeProxy?.close();
    if (bffServer) {
      await new Promise<void>((resolve) => bffServer.close(() => resolve()));
    }
    await identityRuntime?.close();
    await isolatedEnv?.cleanup();
  }, 45_000);

  beforeEach(async () => {
    await isolatedEnv.pool.query(
      `TRUNCATE TABLE
         audit_outbox_events,
         email_verification_request_receipts,
         password_recovery_audit_outbox_events,
         outbox_events,
         password_recovery_verify_intakes,
         password_recovery_intake_requests,
         password_recovery_reset_grants,
         password_recovery_claim_check_payloads,
         two_factor_challenges,
         two_factor_backup_codes,
         two_factors,
         sessions,
         accounts,
         user_role_assignments,
         verifications,
         users
       RESTART IDENTITY CASCADE`
    );
    await isolatedEnv.pool.query(
      `UPDATE identity_revocation_watermarks SET last_seq = 0, earliest_retained_seq = 1 WHERE scope = 'SESSION_REVOCATION'`
    );
    await isolatedEnv.redis.flushdb();
  });

  it('exercises Caddy -> Edge Signer -> Web BFF -> HTTPS+mTLS Identity across all 4 recovery routes, login & Claim Check, rejecting unauthenticated mTLS/Edge calls', async () => {
    const email = 'topo.customer@example.com';
    const oldPass = 'TopologyOldPassphrase#2026!';
    const newPass = 'TopologyNewPassphrase#2026!';
    const uid = generateUUIDv7();
    const passHash = await hashPasswordPwd2Nfc(oldPass, 1);

    await isolatedEnv.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status) VALUES ($1::uuid, 'Topology User', $2::text, true, 'ACTIVE')`,
      [uid, email]
    );
    await isolatedEnv.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash) VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), uid, passHash]
    );
    await isolatedEnv.pool.query(
      `INSERT INTO user_role_assignments (id, user_id, role_code, cinema_id) VALUES ($1::uuid, $2::uuid, 'CUSTOMER', NULL)`,
      [generateUUIDv7(), uid]
    );

    // Direct call to BFF bypassing Edge Signer MUST fail closed 503
    const directBffRes = await fetch(`http://127.0.0.1:${bffPort}/api/auth/forgot-password/request`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '203.0.113.10',
      },
      body: JSON.stringify({ email }),
    });
    expect(directBffRes.status).toBe(503);

    // Direct HTTPS call to Identity WITHOUT client cert MUST fail closed 401
    const rawHttpsNoClientCert = createHttpsMtlsFetch({
      cert: pki['notification-service'].certPem, // wrong CN for web-bff route!
      key: pki['notification-service'].keyPem,
      ca: pki.ca.certPem,
    });
    const wrongCnRes = await rawHttpsNoClientCert(
      `${identityRuntime.baseUrl}/api/v1/identity/password-recovery/request`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-service-key': WEB_BFF_KEY,
          'x-original-client-ip': '203.0.113.10',
        },
        body: JSON.stringify({ email }),
      }
    );
    expect(wrongCnRes.status).toBe(401);

    // Login through Caddy -> Edge Signer -> Web BFF (A-03) -> HTTPS+mTLS Identity
    const loginRes = await fetch(`${edgeProxy.baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '203.0.113.50',
      },
      body: JSON.stringify({ email, password: oldPass, rememberMe: false }),
    });
    expect(loginRes.status).toBe(200);
    const cookiePair = loginRes
      .headers.getSetCookie()
      .find((c) => c.includes('better-auth.session_token='))!
      .split(';')[0]!;

    // 1. Recovery Step 1: /request
    const reqRes = await fetch(`${edgeProxy.baseUrl}/api/auth/forgot-password/request`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '203.0.113.50',
      },
      body: JSON.stringify({ email }),
    });
    expect(reqRes.status).toBe(200);

    const proc = new IdentityIntakeProcessor({
      pool: isolatedEnv.pool,
      recoveryConfig: identityRuntime.recoveryConfig!,
      drawCandidateOtp: () => '012345',
    });
    expect((await proc.processBatch(10)).issuedCount).toBe(1);

    // Clear cooldown in Redis cleanly only for testing Step 2 /resend path immediately
    await isolatedEnv.redis.flushdb();

    // 2. Recovery Step 2: /resend -> supersedes first OTP
    const resendRes = await fetch(`${edgeProxy.baseUrl}/api/auth/forgot-password/resend`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '203.0.113.50',
      },
      body: JSON.stringify({ email }),
    });
    expect(resendRes.status).toBe(200);

    const procResend = new IdentityIntakeProcessor({
      pool: isolatedEnv.pool,
      recoveryConfig: identityRuntime.recoveryConfig!,
      drawCandidateOtp: () => '098765',
    });
    expect((await procResend.processBatch(10)).issuedCount).toBe(1);

    // Notification fetches decrypted Claim Check over real HTTPS+mTLS (CN=notification-service)
    const claimRow = await isolatedEnv.pool.query<{ id: string }>(
      `SELECT id FROM password_recovery_claim_check_payloads WHERE user_id = $1::uuid AND status = 'ACTIVE'`,
      [uid]
    );
    const notifMtlsFetch = createHttpsMtlsFetch({
      cert: pki['notification-service'].certPem,
      key: pki['notification-service'].keyPem,
      ca: pki.ca.certPem,
    });
    const claimRes = await notifMtlsFetch(
      `${identityRuntime.baseUrl}/api/v1/internal/claim-check/${claimRow.rows[0]!.id}`,
      {
        method: 'GET',
        headers: { 'x-internal-service-key': NOTIF_KEY },
      }
    );
    expect(claimRes.status).toBe(200);
    expect(((await claimRes.json()) as { otpCode: string }).otpCode).toBe('098765');

    const verificationEmail = 'topo.verify@example.com';
    const registration = await fetch(`${edgeProxy.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '203.0.113.50',
      },
      body: JSON.stringify({
        fullName: 'Topology Verification',
        email: verificationEmail,
        password: oldPass,
      }),
    });
    expect(registration.status).toBe(200);
    const verificationClaim = await isolatedEnv.pool.query<{ claim_id: string }>(
      `SELECT c.claim_id FROM claim_check_payloads c JOIN users u ON u.id = c.user_id WHERE u.email = $1`,
      [verificationEmail]
    );
    const verificationClaimId = verificationClaim.rows[0]!.claim_id;
    const consumeVerificationClaim = (
      fetchImpl: typeof notifMtlsFetch,
      claimId: string,
      serviceKey = VERIFICATION_CLAIM_KEY
    ) =>
      fetchImpl(`${identityRuntime.baseUrl}/api/internal/claim-check/consume`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-claim-check-key': serviceKey,
          'x-service-id': 'notification-service',
        },
        body: JSON.stringify({ claimId, attemptNumber: 1 }),
      });
    const wrongPurposeForVerification = await consumeVerificationClaim(notifMtlsFetch, claimRow.rows[0]!.id);
    expect(wrongPurposeForVerification.status).toBe(404);
    expect(await wrongPurposeForVerification.json()).toEqual({ deliver: false, reasonCode: 'CLAIM_NOT_FOUND' });
    const wrongPurposeForRecovery = await notifMtlsFetch(
      `${identityRuntime.baseUrl}/api/v1/internal/claim-check/${verificationClaimId}`,
      { headers: { 'x-internal-service-key': NOTIF_KEY } }
    );
    expect(wrongPurposeForRecovery.status).toBe(404);
    expect(await wrongPurposeForRecovery.json()).toMatchObject({ success: false, code: 'CLAIM_PURGED_OR_UNKNOWN' });

    const wrongPurposeKey = await consumeVerificationClaim(notifMtlsFetch, verificationClaimId, NOTIF_KEY);
    expect(wrongPurposeKey.status).toBe(403);
    const wrongPrincipal = await consumeVerificationClaim(createHttpsMtlsFetch({
      cert: pki['web-bff'].certPem,
      key: pki['web-bff'].keyPem,
      ca: pki.ca.certPem,
    }), verificationClaimId);
    expect(wrongPrincipal.status).toBe(401);
    const verificationClaimRes = await consumeVerificationClaim(notifMtlsFetch, verificationClaimId);
    expect(verificationClaimRes.status).toBe(200);
    expect(await verificationClaimRes.json()).toMatchObject({ deliver: true, toEmail: verificationEmail });

    // 3. Recovery Step 2: /verify-otp
    const verifyRes = await fetch(`${edgeProxy.baseUrl}/api/auth/forgot-password/verify-otp`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '::ffff:203.0.113.50',
      },
      body: JSON.stringify({ email, otpCode: '098765' }),
    });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.headers.getSetCookie()).toEqual([]);
    const verifyJson = (await verifyRes.json()) as { verified: boolean; resetGrantToken: string };
    expect(verifyJson.verified).toBe(true);

    // 4. Recovery Step 3: /confirm with existing cookie -> invalidates session & ZERO Set-Cookie
    const confirmRes = await fetch(`${edgeProxy.baseUrl}/api/auth/forgot-password/confirm`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        cookie: cookiePair,
        'x-caddy-verified-client-ip': '203.0.113.50',
      },
      body: JSON.stringify({
        resetGrantToken: verifyJson.resetGrantToken,
        newPassword: newPass,
        confirmPassword: newPass,
      }),
    });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.headers.getSetCookie()).toEqual([]);
    const confirmJson = (await confirmRes.json()) as { currentClientSessionInvalidated: boolean };
    expect(confirmJson.currentClientSessionInvalidated).toBe(true);

    // Session cookie is revoked on get-session through Edge -> BFF -> mTLS Identity
    const getSessRes = await fetch(`${edgeProxy.baseUrl}/api/auth/get-session`, {
      method: 'GET',
      headers: {
        cookie: cookiePair,
        'x-caddy-verified-client-ip': '203.0.113.50',
      },
    });
    expect(getSessRes.status).toBe(200);
    expect(((await getSessRes.json()) as { data: unknown }).data).toBeNull();
  });

  it('maintains independent IP Redis quota buckets across A-01, A-03, and A-05 despite spoofed XFF and normalizes IPv4-mapped/IPv6 literals (PR-25-R06)', async () => {
    const emailA = 'ip.bucket.a@example.com';
    const pass = 'BucketIsolationPass#2026!';
    const uid = generateUUIDv7();
    await isolatedEnv.pool.query(
      `INSERT INTO users (id, name, email, email_verified, status) VALUES ($1::uuid, 'Bucket User', $2::text, true, 'ACTIVE')`,
      [uid, emailA]
    );
    await isolatedEnv.pool.query(
      `INSERT INTO accounts (id, account_id, provider_id, user_id, password_hash) VALUES ($1::uuid, $2::text, 'credential', $2::uuid, $3::text)`,
      [generateUUIDv7(), uid, await hashPasswordPwd2Nfc(pass, 1)]
    );

    // A) A-05 /request: IP 203.0.113.10 exhausts 10 req/15m IP quota while spoofing XFF -> 429; IP 198.51.100.77 STILL passes 200
    for (let i = 0; i < 10; i += 1) {
      const r = await fetch(`${edgeProxy.baseUrl}/api/auth/forgot-password/request`, {
        method: 'POST',
        headers: {
          origin: WEB_ORIGIN,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'x-caddy-verified-client-ip': i % 2 === 0 ? '203.0.113.10' : '::ffff:203.0.113.10',
          'x-forwarded-for': `198.51.100.${200 + i}`,
        },
        body: JSON.stringify({ email: `unknown.${i}@example.com` }),
      });
      expect(r.status).toBe(200);
    }
    const overQuotaRec = await fetch(`${edgeProxy.baseUrl}/api/auth/forgot-password/request`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '203.0.113.10',
        'x-forwarded-for': '198.51.100.250',
      },
      body: JSON.stringify({ email: 'unknown.over@example.com' }),
    });
    expect(overQuotaRec.status).toBe(429);

    const otherIpRec = await fetch(`${edgeProxy.baseUrl}/api/auth/forgot-password/request`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '198.51.100.77',
      },
      body: JSON.stringify({ email: 'unknown.other@example.com' }),
    });
    expect(otherIpRec.status).toBe(200);

    // B) A-01 /register: Exhaust IP 203.0.113.20 quota (5 req) -> 429; IP 2001:db8::9 STILL succeeds 200 and collides only with 2001:0db8::0009
    await isolatedEnv.redis.flushdb();
    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${edgeProxy.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: {
          origin: WEB_ORIGIN,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'x-caddy-verified-client-ip': i % 2 === 0 ? '203.0.113.20' : '::ffff:203.0.113.20',
          'x-forwarded-for': `198.51.100.${10 + i}`,
        },
        body: JSON.stringify({
          fullName: `Reg User ${i}`,
          email: `reg.ip1.${i}@example.com`,
          password: 'CinoraPassphrase2026!',
        }),
      });
      expect(r.status).toBe(200);
    }
    const overReg = await fetch(`${edgeProxy.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '203.0.113.20',
        'x-forwarded-for': '198.51.100.250',
      },
      body: JSON.stringify({
        fullName: 'Reg Over',
        email: 'reg.ip1.over@example.com',
        password: 'CinoraPassphrase2026!',
      }),
    });
    expect(overReg.status).toBe(429);

    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${edgeProxy.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: {
          origin: WEB_ORIGIN,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'x-caddy-verified-client-ip': i % 2 === 0 ? '2001:0db8::0009' : '2001:db8::9',
        },
        body: JSON.stringify({
          fullName: `Reg V6 User ${i}`,
          email: `reg.v6.${i}@example.com`,
          password: 'CinoraPassphrase2026!',
        }),
      });
      expect(r.status).toBe(200);
    }
    const overRegV6 = await fetch(`${edgeProxy.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '2001:db8:0000:0000::9',
      },
      body: JSON.stringify({
        fullName: 'Reg V6 Over',
        email: 'reg.v6.over@example.com',
        password: 'CinoraPassphrase2026!',
      }),
    });
    expect(overRegV6.status).toBe(429);

    // C) A-03 /sign-in/email: Exhaust 30 req/min/IP on 203.0.113.30 across distinct unknown emails -> 429; IP 198.51.100.88 STILL signs in 200
    await isolatedEnv.redis.flushdb();
    for (let i = 0; i < 30; i += 1) {
      const r = await fetch(`${edgeProxy.baseUrl}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: {
          origin: WEB_ORIGIN,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'x-caddy-verified-client-ip': i % 2 === 0 ? '203.0.113.30' : '::ffff:203.0.113.30',
          'x-forwarded-for': `198.51.100.${50 + i}`,
        },
        body: JSON.stringify({
          email: `nonexistent.${i}@example.com`,
          password: 'WrongLoginPass#2026!',
          rememberMe: false,
        }),
      });
      expect(r.status).toBe(401);
    }
    const overLogin = await fetch(`${edgeProxy.baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '203.0.113.30',
        'x-forwarded-for': '198.51.100.254',
      },
      body: JSON.stringify({
        email: emailA,
        password: pass,
        rememberMe: false,
      }),
    });
    expect(overLogin.status).toBe(429);

    const otherIpLogin = await fetch(`${edgeProxy.baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        origin: WEB_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-caddy-verified-client-ip': '198.51.100.88',
      },
      body: JSON.stringify({
        email: emailA,
        password: pass,
        rememberMe: false,
      }),
    });
    expect(otherIpLogin.status).toBe(200);
  });
});
